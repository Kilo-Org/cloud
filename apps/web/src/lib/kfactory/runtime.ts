import 'server-only';

import { attachDatabasePool } from '@vercel/functions';
import { sql } from 'drizzle-orm';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isConfirmedVercelProduction } from '@kilocode/web-shared/lib/sts-deployment';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { agentSecretEncryption } from '@/lib/cloud-agent/secret-encryption';
import { canCurrentUserAccessKFactory } from '@/lib/admin/admin-permissions';
import { kfactoryBlobStore } from './blob';
import * as kfactoryConfigurations from './configurations';
import * as kfactoryDocuments from './documents';
import * as kfactoryMessagesModule from './messages';
import * as kfactoryTasks from './tasks';
import * as kfactoryTransitions from './transitions';
import { readKFactoryContent } from './content';
import { openKFactoryDatabase, type KFactoryDatabase } from './database';
import {
  eraseKFactoryOwner,
  type KFactoryOwnerErasureOptions,
  type KFactoryOwnerErasureResult,
} from './erase-owner';
import {
  artifactAcknowledgments,
  artifactAcceptances,
  artifactConsumptions,
  artifactPublications,
  contextLinks,
  handoffRevisionOutputs,
  handoffRevisions,
  handoffs,
} from './handoff-schema';
import { readKFactoryInstructions } from './instructions';
import { readKFactoryJournalPage } from './journal';
import {
  bindKFactoryConfigurationProfile,
  type KFactoryConfigurationProfileInput,
} from './profile-bindings';
import { publishKFactoryConfigurationProfile } from './profile-publication';
import { createCloudProfileStore } from './profile-store';
import {
  attemptInstructions,
  configurationProfileBindings,
  configurationProfileManagedItems,
  configurationProfilePublications,
  configurationRevisions,
  configurationRevisionSkills,
  configurations,
  contentVersions,
  documentRevisions,
  documents,
  kfactoryJournal,
  kfactoryMessages as kfactoryMessagesTable,
  idempotencyRecords,
  instructionVersions,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from './schema';
import { manualAssertions } from './transition-schema';
import type { KFactoryWorkflowDefinition } from './workflows';

export function kfactoryEnabled() {
  return (
    process.env.FACTORY_ENABLED === 'true' &&
    (process.env.VERCEL !== '1' || isConfirmedVercelProduction(process.env))
  );
}

const TRANSIENT_SECRET_READ_REASONS: ReadonlySet<string> = new Set([
  'unavailable',
  'transport',
  'load',
]);

export class KFactoryConfigurationError extends Error {
  override name = 'KFactoryConfigurationError';
}

type KFactoryDatabasePool = ReturnType<typeof openKFactoryDatabase> & {
  connectionString: string;
  activeOperations: number;
};

type KFactoryDatabasePoolSlot = {
  pool?: KFactoryDatabasePool;
};

const runtimeDatabasePool: KFactoryDatabasePoolSlot = {};
const deletionDatabasePool: KFactoryDatabasePoolSlot = {};

function closeRetiredPool(slot: KFactoryDatabasePoolSlot, retired: KFactoryDatabasePool) {
  if (retired === slot.pool || retired.activeOperations > 0) return;
  void retired.pool
    .end()
    .catch(() => console.warn('Could not close retired KFactory database pool'));
}

type KFactoryDatabaseSecretName = 'FACTORY_DATABASE_URL' | 'FACTORY_DELETION_DATABASE_URL';

async function readKFactoryDatabaseUrl(secretName: KFactoryDatabaseSecretName): Promise<string> {
  let connectionString: string;
  try {
    connectionString = await readServerSecret(secretName);
  } catch (error) {
    const missingConfiguration =
      error instanceof Error && /missing|not[_ ]granted|denied|not configured/i.test(error.message);
    if (
      !missingConfiguration &&
      TRANSIENT_SECRET_READ_REASONS.has(stsSecretReadFailureReason(error))
    ) {
      throw error;
    }
    throw new KFactoryConfigurationError('KFactory database is not configured', { cause: error });
  }
  if (!connectionString.trim()) {
    throw new KFactoryConfigurationError('KFactory database is not configured');
  }
  return connectionString;
}

async function withKFactoryDatabasePool<T>(
  slot: KFactoryDatabasePoolSlot,
  connectionString: string,
  operation: (db: KFactoryDatabase) => Promise<T>
): Promise<T> {
  let current = slot.pool;
  if (!current || current.connectionString !== connectionString) {
    const previous = current;
    let opened: ReturnType<typeof openKFactoryDatabase>;
    try {
      opened = openKFactoryDatabase(connectionString);
    } catch (error) {
      throw new KFactoryConfigurationError('KFactory database is not configured', { cause: error });
    }
    if (process.env.VERCEL === '1') attachDatabasePool(opened.pool);
    current = { ...opened, connectionString, activeOperations: 0 };
    slot.pool = current;
    if (previous) closeRetiredPool(slot, previous);
  }

  const active = current;
  active.activeOperations++;
  try {
    return await operation(active.db);
  } finally {
    active.activeOperations--;
    closeRetiredPool(slot, active);
  }
}

async function withKFactoryDatabaseConnection<T>(
  operation: (db: KFactoryDatabase) => Promise<T>
): Promise<T> {
  return withKFactoryDatabasePool(
    runtimeDatabasePool,
    await readKFactoryDatabaseUrl('FACTORY_DATABASE_URL'),
    operation
  );
}

export async function withKFactoryDatabase<T>(
  operation: (db: KFactoryDatabase) => Promise<T>
): Promise<T> {
  if (!kfactoryEnabled()) throw new Error('KFactory is disabled');
  return withKFactoryDatabaseConnection(operation);
}

const BLOB_CONFIGURATION_ERROR_PATTERN =
  /OIDC|store[_ ]?id|dedicated|configuration|not configured|required|missing/i;

function isKFactoryBlobConfigurationError(error: unknown): boolean {
  return error instanceof Error && BLOB_CONFIGURATION_ERROR_PATTERN.test(error.message);
}

/**
 * Erases an owner's Factory records and private blobs even while product traffic is
 * disabled. The product switch only controls user-facing access, not data lifecycle work.
 */
export async function eraseKFactoryOwnerData(
  ownerId: string,
  options: KFactoryOwnerErasureOptions = {}
): Promise<KFactoryOwnerErasureResult> {
  const connectionString = await readKFactoryDatabaseUrl('FACTORY_DELETION_DATABASE_URL');
  let store: Awaited<ReturnType<typeof kfactoryBlobStore>>;
  try {
    store = await kfactoryBlobStore();
  } catch (error) {
    if (isKFactoryBlobConfigurationError(error)) {
      throw new KFactoryConfigurationError('KFactory Blob is not configured', { cause: error });
    }
    throw error;
  }
  return withKFactoryDatabasePool(deletionDatabasePool, connectionString, db =>
    eraseKFactoryOwner(db, store, ownerId, options)
  );
}

export async function getKFactoryAccess(
  userId: string
): Promise<'allowed' | 'denied' | 'unavailable'> {
  if (!kfactoryEnabled()) return 'denied';
  try {
    if (!(await canCurrentUserAccessKFactory(userId))) return 'denied';
    // Check runtime connectivity and read privileges without fetching any user data.
    await withKFactoryDatabase(db =>
      db.execute(sql`
        select 1 from ${attemptInstructions} where false
        union all select 1 from ${instructionVersions} where false
        union all select 1 from ${contentVersions} where false
        union all select 1 from ${kfactoryJournal} where false
        union all select 1 from ${idempotencyRecords} where false
        union all select 1 from ${configurations} where false
        union all select 1 from ${configurationRevisions} where false
        union all select 1 from ${configurationRevisionSkills} where false
        union all select 1 from ${configurationProfileBindings} where false
        union all select 1 from ${configurationProfileManagedItems} where false
        union all select 1 from ${configurationProfilePublications} where false
        union all select 1 from ${tasks} where false
        union all select 1 from ${taskRevisions} where false
        union all select 1 from ${taskRevisionMilestones} where false
        union all select 1 from ${taskRevisionUnits} where false
        union all select 1 from ${taskRevisionUnitConditions} where false
        union all select 1 from ${taskRevisionUnitChecklist} where false
        union all select 1 from ${documents} where false
        union all select 1 from ${documentRevisions} where false
        union all select 1 from ${kfactoryMessagesTable} where false
        union all select 1 from ${artifactPublications} where false
        union all select 1 from ${artifactAcceptances} where false
        union all select 1 from ${artifactConsumptions} where false
        union all select 1 from ${artifactAcknowledgments} where false
        union all select 1 from ${handoffs} where false
        union all select 1 from ${handoffRevisions} where false
        union all select 1 from ${handoffRevisionOutputs} where false
        union all select 1 from ${contextLinks} where false
        union all select 1 from ${manualAssertions} where false
      `)
    );
    await kfactoryBlobStore();
    return 'allowed';
  } catch {
    console.warn('KFactory access check unavailable');
    return 'unavailable';
  }
}

export function downloadKFactoryInstruction(ownerId: string, versionId: string) {
  return withKFactoryDatabase(async db =>
    readKFactoryInstructions(db, await kfactoryBlobStore(), ownerId, versionId)
  );
}

export function downloadKFactoryContent(ownerId: string, versionId: string) {
  return withKFactoryDatabase(async db =>
    readKFactoryContent(db, await kfactoryBlobStore(), ownerId, versionId)
  );
}

export function listKFactoryConfigurationsForOwner(ownerId: string) {
  return withKFactoryDatabase(db => kfactoryConfigurations.listKFactoryConfigurations(db, ownerId));
}

export function getKFactoryConfigurationForOwner(ownerId: string, configurationId: string) {
  return withKFactoryDatabase(db =>
    kfactoryConfigurations.getKFactoryConfiguration(db, ownerId, configurationId)
  );
}

export function createKFactoryConfigurationForOwner(
  ownerId: string,
  idempotencyKey: string,
  input: { workflow?: KFactoryWorkflowDefinition } = {}
) {
  return withKFactoryDatabase(async db =>
    kfactoryConfigurations.createKFactoryConfiguration(db, await kfactoryBlobStore(), {
      ownerId,
      idempotencyKey,
      ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    })
  );
}

export function reviseKFactoryConfigurationForOwner(
  ownerId: string,
  configurationId: string,
  input: {
    idempotencyKey: string;
    expectedVersion: number;
    prompt?: string;
    skills?: readonly kfactoryConfigurations.KFactoryConfigurationSkill[];
    workflow?: KFactoryWorkflowDefinition | null;
  }
) {
  return withKFactoryDatabase(async db =>
    kfactoryConfigurations.reviseKFactoryConfiguration(db, await kfactoryBlobStore(), {
      ownerId,
      configurationId,
      ...input,
    })
  );
}

export function readKFactoryConfigurationRevisionForOwner(
  ownerId: string,
  configurationId: string,
  revisionId: string
) {
  return withKFactoryDatabase(async db =>
    kfactoryConfigurations.readKFactoryConfigurationRevision(
      db,
      await kfactoryBlobStore(),
      ownerId,
      configurationId,
      revisionId
    )
  );
}

export function readKFactoryConfigurationJournalForOwner(
  ownerId: string,
  configurationId: string,
  input: { limit?: number; cursor?: string | null }
) {
  return withKFactoryDatabase(db =>
    readKFactoryJournalPage(db, { ownerId, configurationId, ...input })
  );
}

function cloudProfileStoreForOwner(ownerId: string) {
  return createCloudProfileStore({
    db: cloudDb,
    ownerId,
    encryption: agentSecretEncryption(),
  });
}

export function bindKFactoryConfigurationProfileForOwner(
  ownerId: string,
  configurationId: string,
  input: {
    idempotencyKey: string;
    choice: KFactoryConfigurationProfileInput;
  }
) {
  return withKFactoryDatabase(db =>
    bindKFactoryConfigurationProfile({
      db,
      store: cloudProfileStoreForOwner(ownerId),
      ownerId,
      configurationId,
      idempotencyKey: input.idempotencyKey,
      choice: input.choice,
    })
  );
}

export function publishKFactoryConfigurationProfileForOwner(
  ownerId: string,
  configurationId: string,
  input: { idempotencyKey: string; revisionId: string }
) {
  return withKFactoryDatabase(async db =>
    publishKFactoryConfigurationProfile({
      db,
      store: await kfactoryBlobStore(),
      profileStore: cloudProfileStoreForOwner(ownerId),
      ownerId,
      configurationId,
      idempotencyKey: input.idempotencyKey,
      revisionId: input.revisionId,
    })
  );
}

export function listKFactoryTasksForOwner(ownerId: string) {
  return withKFactoryDatabase(db => kfactoryTasks.listKFactoryTasks(db, ownerId));
}

export function getKFactoryTaskSummaryForOwner(ownerId: string, taskId: string) {
  return withKFactoryDatabase(db => kfactoryTasks.getKFactoryTaskSummary(db, ownerId, taskId));
}

export function getKFactoryTaskForOwner(ownerId: string, taskId: string) {
  return withKFactoryDatabase(async db =>
    kfactoryTasks.getKFactoryTask(db, await kfactoryBlobStore(), ownerId, taskId)
  );
}

export function createKFactoryTaskForOwner(
  ownerId: string,
  idempotencyKey: string,
  input: kfactoryTasks.CreateKFactoryTaskInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryTasks.createKFactoryTask(db, await kfactoryBlobStore(), {
      ownerId,
      idempotencyKey,
      input,
    })
  );
}

export function previewKFactoryTaskForOwner(
  ownerId: string,
  taskId: string,
  input: kfactoryTasks.UpdateKFactoryTaskInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryTasks.previewKFactoryTask(db, await kfactoryBlobStore(), {
      ownerId,
      taskId,
      input,
    })
  );
}

export function reviseKFactoryTaskForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryTasks.UpdateKFactoryTaskInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryTasks.reviseKFactoryTask(db, await kfactoryBlobStore(), {
      ownerId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}

export function readKFactoryTaskRevisionForOwner(
  ownerId: string,
  taskId: string,
  revisionId: string
) {
  return withKFactoryDatabase(async db =>
    kfactoryTasks.readKFactoryTaskRevision(
      db,
      await kfactoryBlobStore(),
      ownerId,
      taskId,
      revisionId
    )
  );
}

export function readKFactoryTaskJournalForOwner(
  ownerId: string,
  taskId: string,
  input: { limit?: number; cursor?: string | null }
) {
  return withKFactoryDatabase(db => readKFactoryJournalPage(db, { ownerId, taskId, ...input }));
}

export function listKFactoryDocumentsForOwner(
  ownerId: string,
  taskId: string,
  input: kfactoryDocuments.ListKFactoryDocumentsInput
) {
  return withKFactoryDatabase(db =>
    kfactoryDocuments.listKFactoryDocuments(db, ownerId, taskId, input)
  );
}

export function getKFactoryDocumentForOwner(ownerId: string, taskId: string, documentId: string) {
  return withKFactoryDatabase(async db =>
    kfactoryDocuments.getKFactoryDocument(
      db,
      await kfactoryBlobStore(),
      ownerId,
      taskId,
      documentId
    )
  );
}

export function readKFactoryDocumentRevisionForOwner(
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
) {
  return withKFactoryDatabase(async db =>
    kfactoryDocuments.readKFactoryDocumentRevision(
      db,
      await kfactoryBlobStore(),
      ownerId,
      taskId,
      documentId,
      revisionId
    )
  );
}

export function downloadKFactoryDocumentRevisionForOwner(
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
) {
  return withKFactoryDatabase(async db =>
    kfactoryDocuments.downloadKFactoryDocumentRevision(
      db,
      await kfactoryBlobStore(),
      ownerId,
      taskId,
      documentId,
      revisionId
    )
  );
}

export function createKFactoryDocumentForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryDocuments.CreateKFactoryDocumentInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryDocuments.createKFactoryDocument(db, await kfactoryBlobStore(), {
      ownerId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}

export function reviseKFactoryDocumentForOwner(
  ownerId: string,
  taskId: string,
  documentId: string,
  idempotencyKey: string,
  input: kfactoryDocuments.ReviseKFactoryDocumentInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryDocuments.reviseKFactoryDocument(db, await kfactoryBlobStore(), {
      ownerId,
      taskId,
      documentId,
      idempotencyKey,
      input,
    })
  );
}

export function retireKFactoryDocumentForOwner(
  ownerId: string,
  taskId: string,
  documentId: string,
  idempotencyKey: string,
  input: kfactoryDocuments.RetireKFactoryDocumentInput
) {
  return withKFactoryDatabase(db =>
    kfactoryDocuments.retireKFactoryDocument(db, {
      ownerId,
      taskId,
      documentId,
      idempotencyKey,
      input,
    })
  );
}

export function listKFactoryMessagesForOwner(
  ownerId: string,
  taskId: string,
  input: kfactoryMessagesModule.ListKFactoryMessagesInput
) {
  return withKFactoryDatabase(db =>
    kfactoryMessagesModule.listKFactoryMessages(db, ownerId, taskId, input)
  );
}

export function getKFactoryMessageForOwner(ownerId: string, taskId: string, messageId: string) {
  return withKFactoryDatabase(async db =>
    kfactoryMessagesModule.getKFactoryMessage(
      db,
      await kfactoryBlobStore(),
      ownerId,
      taskId,
      messageId
    )
  );
}

export function createKFactoryMessageForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryMessagesModule.CreateKFactoryMessageInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryMessagesModule.createKFactoryMessage(db, await kfactoryBlobStore(), {
      ownerId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}

export function getKFactoryTaskTransitionsForOwner(ownerId: string, taskId: string) {
  return withKFactoryDatabase(db =>
    kfactoryTransitions.getKFactoryTaskTransitions(db, { ownerId, taskId })
  );
}

export function assertKFactoryConditionForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryTransitions.KFactoryAssertionInput
) {
  return withKFactoryDatabase(db =>
    kfactoryTransitions.assertKFactoryCondition(db, {
      ownerId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}

export function advanceKFactoryTransitionForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryTransitions.KFactoryTransitionInput
) {
  return withKFactoryDatabase(db =>
    kfactoryTransitions.advanceKFactoryTransition(db, {
      ownerId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}
