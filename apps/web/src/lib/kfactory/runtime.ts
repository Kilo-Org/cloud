import 'server-only';

import { attachDatabasePool } from '@vercel/functions';
import { sql } from 'drizzle-orm';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isConfirmedVercelProduction } from '@kilocode/web-shared/lib/sts-deployment';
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

function isLocalKFactoryDevelopment() {
  const unsetOrBlank = (value: string | undefined) => value === undefined || value === '';
  const unsetOrDevelopment = (value: string | undefined) =>
    unsetOrBlank(value) || value === 'development';
  return (
    process.env.NODE_ENV !== 'production' &&
    unsetOrBlank(process.env.VERCEL) &&
    unsetOrDevelopment(process.env.VERCEL_ENV) &&
    unsetOrDevelopment(process.env.VERCEL_TARGET_ENV)
  );
}

export function kfactoryEnabled() {
  return isConfirmedVercelProduction(process.env) || isLocalKFactoryDevelopment();
}

type KFactoryDatabasePool = ReturnType<typeof openKFactoryDatabase> & {
  connectionString: string;
  activeOperations: number;
};

let database: KFactoryDatabasePool | undefined;

const STORAGE_READINESS_TTL_MS = 2_000;

type KFactoryReadinessCache = {
  pool: KFactoryDatabasePool;
  expiresAt: number;
};

type KFactoryReadinessProbe = {
  pool: KFactoryDatabasePool;
  generation: number;
  promise: Promise<void>;
};

let readinessCache: KFactoryReadinessCache | undefined;
let readinessProbe: KFactoryReadinessProbe | undefined;
let readinessGeneration = 0;

function invalidateKFactoryReadiness() {
  readinessGeneration++;
  readinessCache = undefined;
  readinessProbe = undefined;
}

function closeRetiredPool(retired: KFactoryDatabasePool) {
  if (retired === database || retired.activeOperations > 0) return;
  void retired.pool
    .end()
    .catch(() => console.warn('Could not close retired KFactory database pool'));
}

async function readKFactoryDatabaseConnectionString(): Promise<string> {
  try {
    return await readServerSecret('FACTORY_DATABASE_URL');
  } catch (error) {
    invalidateKFactoryReadiness();
    throw error;
  }
}

function getOrCreateKFactoryDatabasePool(connectionString: string): KFactoryDatabasePool {
  if (database?.connectionString === connectionString) return database;
  invalidateKFactoryReadiness();
  const previous = database;
  const { db, pool } = openKFactoryDatabase(connectionString);
  if (process.env.VERCEL === '1') attachDatabasePool(pool);
  database = { db, pool, connectionString, activeOperations: 0 };
  if (previous) closeRetiredPool(previous);
  return database;
}

async function withKFactoryPool<T>(
  pool: KFactoryDatabasePool,
  operation: (db: KFactoryDatabase) => Promise<T>
): Promise<T> {
  pool.activeOperations++;
  try {
    return await operation(pool.db);
  } finally {
    pool.activeOperations--;
    closeRetiredPool(pool);
  }
}

export async function withKFactoryDatabase<T>(
  operation: (db: KFactoryDatabase) => Promise<T>
): Promise<T> {
  if (!kfactoryEnabled()) {
    invalidateKFactoryReadiness();
    throw new Error('KFactory is disabled');
  }
  const connectionString = await readKFactoryDatabaseConnectionString();
  const current = getOrCreateKFactoryDatabasePool(connectionString);
  return withKFactoryPool(current, operation);
}

async function probeKFactoryDatabase(pool: KFactoryDatabasePool): Promise<void> {
  const generation = readinessGeneration;
  const active = readinessProbe;
  if (active && active.pool === pool && active.generation === generation) {
    return active.promise;
  }

  const promise = (async () => {
    try {
      // Check runtime connectivity and read privileges without fetching any user data.
      await withKFactoryPool(pool, db =>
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
      if (readinessGeneration === generation && database === pool) {
        readinessCache = { pool, expiresAt: Date.now() + STORAGE_READINESS_TTL_MS };
      }
    } catch (error) {
      if (readinessGeneration === generation && database === pool) {
        invalidateKFactoryReadiness();
      }
      throw error;
    } finally {
      if (readinessProbe?.pool === pool && readinessProbe.generation === generation) {
        readinessProbe = undefined;
      }
    }
  })();
  readinessProbe = { pool, generation, promise };
  return promise;
}

function hasFreshKFactoryReadiness(pool: KFactoryDatabasePool): boolean {
  return (
    readinessCache !== undefined &&
    readinessCache.pool === pool &&
    readinessCache.expiresAt > Date.now()
  );
}

export async function getKFactoryStorageStatus(): Promise<'available' | 'unavailable'> {
  if (!kfactoryEnabled()) {
    invalidateKFactoryReadiness();
    return 'unavailable';
  }
  try {
    const connectionString = await readKFactoryDatabaseConnectionString();
    const current = getOrCreateKFactoryDatabasePool(connectionString);
    // Per-request OIDC initialization runs alongside the database readiness probe
    // and is never cached.
    const blobInitialization = kfactoryBlobStore();
    const databaseProbe = hasFreshKFactoryReadiness(current)
      ? Promise.resolve()
      : probeKFactoryDatabase(current);
    await Promise.all([databaseProbe, blobInitialization]);
    return 'available';
  } catch {
    console.warn('KFactory access check unavailable');
    return 'unavailable';
  }
}

export async function getKFactoryAccess(
  userId: string
): Promise<'allowed' | 'denied' | 'unavailable'> {
  if (!kfactoryEnabled()) return 'denied';
  try {
    if (!(await canCurrentUserAccessKFactory(userId))) return 'denied';
  } catch {
    console.warn('KFactory access check unavailable');
    return 'unavailable';
  }
  return (await getKFactoryStorageStatus()) === 'available' ? 'allowed' : 'unavailable';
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

export function listKFactoryConfigurationRevisionsForOwner(
  ownerId: string,
  configurationId: string
) {
  return withKFactoryDatabase(db =>
    kfactoryConfigurations.listKFactoryConfigurationRevisions(db, ownerId, configurationId)
  );
}

export function createKFactoryConfigurationForOwner(
  ownerId: string,
  actorUserId: string,
  idempotencyKey: string,
  input: { workflow?: KFactoryWorkflowDefinition } = {}
) {
  return withKFactoryDatabase(async db =>
    kfactoryConfigurations.createKFactoryConfiguration(db, await kfactoryBlobStore(), {
      ownerId,
      actorUserId,
      idempotencyKey,
      ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    })
  );
}

export function reviseKFactoryConfigurationForOwner(
  ownerId: string,
  actorUserId: string,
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
      actorUserId,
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

function cloudProfileStoreForActor(actorUserId: string) {
  return createCloudProfileStore({
    db: cloudDb,
    ownerId: actorUserId,
    encryption: agentSecretEncryption(),
  });
}

export function bindKFactoryConfigurationProfileForOwner(
  ownerId: string,
  actorUserId: string,
  configurationId: string,
  input: {
    idempotencyKey: string;
    choice: KFactoryConfigurationProfileInput;
  }
) {
  if (ownerId.startsWith('org:')) {
    return Promise.resolve({ status: 'error', error: 'profile_personal_only' } as const);
  }
  return withKFactoryDatabase(db =>
    bindKFactoryConfigurationProfile({
      db,
      store: cloudProfileStoreForActor(actorUserId),
      ownerId,
      actorUserId,
      configurationId,
      idempotencyKey: input.idempotencyKey,
      choice: input.choice,
    })
  );
}

export function publishKFactoryConfigurationProfileForOwner(
  ownerId: string,
  actorUserId: string,
  configurationId: string,
  input: { idempotencyKey: string; revisionId: string }
) {
  if (ownerId.startsWith('org:')) {
    return Promise.resolve({
      status: 'error',
      error: { code: 'profile_personal_only' },
    } as const);
  }
  return withKFactoryDatabase(async db =>
    publishKFactoryConfigurationProfile({
      db,
      store: await kfactoryBlobStore(),
      profileStore: cloudProfileStoreForActor(actorUserId),
      ownerId,
      actorUserId,
      configurationId,
      idempotencyKey: input.idempotencyKey,
      revisionId: input.revisionId,
    })
  );
}

export function listKFactoryTasksForOwner(ownerId: string) {
  return withKFactoryDatabase(db => kfactoryTasks.listKFactoryTasks(db, ownerId));
}

export function listKFactoryTaskTreeForOwner(ownerId: string) {
  return withKFactoryDatabase(db => kfactoryTasks.listKFactoryTaskTree(db, ownerId));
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
  actorUserId: string,
  idempotencyKey: string,
  input: kfactoryTasks.CreateKFactoryTaskInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryTasks.createKFactoryTask(db, await kfactoryBlobStore(), {
      ownerId,
      actorUserId,
      idempotencyKey,
      input,
    })
  );
}

export function previewKFactoryTaskForOwner(
  ownerId: string,
  actorUserId: string,
  taskId: string,
  input: kfactoryTasks.UpdateKFactoryTaskInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryTasks.previewKFactoryTask(db, await kfactoryBlobStore(), {
      ownerId,
      actorUserId,
      taskId,
      input,
    })
  );
}

export function reviseKFactoryTaskForOwner(
  ownerId: string,
  actorUserId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryTasks.UpdateKFactoryTaskInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryTasks.reviseKFactoryTask(db, await kfactoryBlobStore(), {
      ownerId,
      actorUserId,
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
  actorUserId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryDocuments.CreateKFactoryDocumentInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryDocuments.createKFactoryDocument(db, await kfactoryBlobStore(), {
      ownerId,
      actorUserId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}

export function reviseKFactoryDocumentForOwner(
  ownerId: string,
  actorUserId: string,
  taskId: string,
  documentId: string,
  idempotencyKey: string,
  input: kfactoryDocuments.ReviseKFactoryDocumentInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryDocuments.reviseKFactoryDocument(db, await kfactoryBlobStore(), {
      ownerId,
      actorUserId,
      taskId,
      documentId,
      idempotencyKey,
      input,
    })
  );
}

export function retireKFactoryDocumentForOwner(
  ownerId: string,
  actorUserId: string,
  taskId: string,
  documentId: string,
  idempotencyKey: string,
  input: kfactoryDocuments.RetireKFactoryDocumentInput
) {
  return withKFactoryDatabase(db =>
    kfactoryDocuments.retireKFactoryDocument(db, {
      ownerId,
      actorUserId,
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
  actorUserId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryMessagesModule.CreateKFactoryMessageInput
) {
  return withKFactoryDatabase(async db =>
    kfactoryMessagesModule.createKFactoryMessage(db, await kfactoryBlobStore(), {
      ownerId,
      actorUserId,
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
  actorUserId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryTransitions.KFactoryAssertionInput
) {
  return withKFactoryDatabase(db =>
    kfactoryTransitions.assertKFactoryCondition(db, {
      ownerId,
      actorUserId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}

export function advanceKFactoryTransitionForOwner(
  ownerId: string,
  actorUserId: string,
  taskId: string,
  idempotencyKey: string,
  input: kfactoryTransitions.KFactoryTransitionInput
) {
  return withKFactoryDatabase(db =>
    kfactoryTransitions.advanceKFactoryTransition(db, {
      ownerId,
      actorUserId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}
