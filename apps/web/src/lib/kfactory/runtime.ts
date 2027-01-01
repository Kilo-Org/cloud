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
import { hasReadyKFactoryContent, readKFactoryContent } from './content';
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
import { readKFactoryJournalPage, readKFactoryTaskJournalPage } from './journal';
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
  const enabled = isConfirmedVercelProduction(process.env) || isLocalKFactoryDevelopment();
  if (!enabled) invalidateKFactoryStorageReadiness();
  return enabled;
}

type KFactoryDatabasePool = ReturnType<typeof openKFactoryDatabase> & {
  connectionString: string;
  activeOperations: number;
};

type KFactoryStorageReadinessProbe = {
  database: KFactoryDatabasePool;
  connectionString: string;
  blobConfig: string;
  superseded: boolean;
  promise: Promise<'available' | 'unavailable'>;
};

type KFactoryStorageReadinessCache = {
  database: KFactoryDatabasePool;
  connectionString: string;
  blobConfig: string;
  expiresAt: number;
};

const KFACTORY_STORAGE_READINESS_TTL_MS = 5_000;

let database: KFactoryDatabasePool | undefined;
let storageReadinessCache: KFactoryStorageReadinessCache | undefined;
let storageReadinessProbe: KFactoryStorageReadinessProbe | undefined;

function kfactoryBlobConfig() {
  return JSON.stringify([
    process.env.FACTORY_BLOB_STORE_ID?.trim() ?? '',
    process.env.NODE_ENV ?? '',
    process.env.VERCEL_BLOB_API_URL?.trim() ?? '',
  ]);
}

function invalidateKFactoryStorageReadiness() {
  storageReadinessCache = undefined;
  const retired = storageReadinessProbe;
  storageReadinessProbe = undefined;
  if (retired) retired.superseded = true;
}

function invalidateKFactoryStorageReadinessFor(databasePool: KFactoryDatabasePool) {
  if (storageReadinessCache?.database === databasePool) storageReadinessCache = undefined;
  if (storageReadinessProbe?.database === databasePool) {
    const retired = storageReadinessProbe;
    storageReadinessProbe = undefined;
    retired.superseded = true;
  }
}

export function resetKFactoryStorageReadinessForTests() {
  invalidateKFactoryStorageReadiness();
}

function closeRetiredPool(retired: KFactoryDatabasePool) {
  if (retired === database || retired.activeOperations > 0) return;
  void retired.pool
    .end()
    .catch(() => console.warn('Could not close retired KFactory database pool'));
}

function getOrOpenKFactoryDatabase(connectionString: string): KFactoryDatabasePool {
  let current = database;
  if (current?.connectionString !== connectionString) {
    invalidateKFactoryStorageReadiness();
    const previous = current;
    const { db, pool } = openKFactoryDatabase(connectionString);
    if (process.env.VERCEL === '1') attachDatabasePool(pool);
    current = { db, pool, connectionString, activeOperations: 0 };
    database = current;
    if (previous) closeRetiredPool(previous);
  }
  return current;
}

async function withKFactoryDatabaseForConnection<T>(
  connectionString: string,
  operation: (db: KFactoryDatabase) => Promise<T>
): Promise<T> {
  if (!kfactoryEnabled()) throw new Error('KFactory is disabled');
  let current: KFactoryDatabasePool;
  try {
    current = getOrOpenKFactoryDatabase(connectionString);
  } catch (error) {
    invalidateKFactoryStorageReadiness();
    throw error;
  }
  current.activeOperations++;
  try {
    return await operation(current.db);
  } catch (error) {
    invalidateKFactoryStorageReadinessFor(current);
    throw error;
  } finally {
    current.activeOperations--;
    closeRetiredPool(current);
  }
}

export async function withKFactoryDatabase<T>(
  operation: (db: KFactoryDatabase) => Promise<T>
): Promise<T> {
  if (!kfactoryEnabled()) throw new Error('KFactory is disabled');
  let connectionString: string;
  try {
    connectionString = await readServerSecret('FACTORY_DATABASE_URL');
  } catch (error) {
    invalidateKFactoryStorageReadiness();
    throw error;
  }
  return withKFactoryDatabaseForConnection(connectionString, operation);
}

async function runKFactoryStorageReadinessProbe(
  probe: KFactoryStorageReadinessProbe
): Promise<'available' | 'unavailable'> {
  try {
    // Check runtime connectivity and read privileges without fetching any user data.
    await withKFactoryDatabaseForConnection(probe.connectionString, db =>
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
    if (
      storageReadinessProbe === probe &&
      !probe.superseded &&
      database === probe.database &&
      kfactoryEnabled() &&
      kfactoryBlobConfig() === probe.blobConfig
    ) {
      storageReadinessCache = {
        database: probe.database,
        connectionString: probe.connectionString,
        blobConfig: probe.blobConfig,
        expiresAt: Date.now() + KFACTORY_STORAGE_READINESS_TTL_MS,
      };
      storageReadinessProbe = undefined;
    }
    return 'available';
  } catch {
    if (storageReadinessProbe === probe) {
      storageReadinessProbe = undefined;
      if (
        storageReadinessCache?.database === probe.database &&
        storageReadinessCache.connectionString === probe.connectionString &&
        storageReadinessCache.blobConfig === probe.blobConfig
      ) {
        storageReadinessCache = undefined;
      }
    }
    console.warn('KFactory access check unavailable');
    return 'unavailable';
  }
}

export async function getKFactoryStorageStatus(): Promise<'available' | 'unavailable'> {
  for (;;) {
    if (!kfactoryEnabled()) return 'unavailable';
    let connectionString: string;
    try {
      connectionString = await readServerSecret('FACTORY_DATABASE_URL');
    } catch {
      invalidateKFactoryStorageReadiness();
      console.warn('KFactory access check unavailable');
      return 'unavailable';
    }

    const blobConfig = kfactoryBlobConfig();
    const cached = storageReadinessCache;
    if (
      cached &&
      cached.database === database &&
      cached.connectionString === connectionString &&
      cached.blobConfig === blobConfig &&
      Date.now() < cached.expiresAt
    ) {
      return 'available';
    }
    if (cached) storageReadinessCache = undefined;

    let databasePool: KFactoryDatabasePool;
    try {
      databasePool = getOrOpenKFactoryDatabase(connectionString);
    } catch {
      invalidateKFactoryStorageReadiness();
      console.warn('KFactory access check unavailable');
      return 'unavailable';
    }

    const activeProbe = storageReadinessProbe;
    let probe: KFactoryStorageReadinessProbe;
    if (
      activeProbe &&
      !activeProbe.superseded &&
      activeProbe.database === databasePool &&
      activeProbe.connectionString === connectionString &&
      activeProbe.blobConfig === blobConfig
    ) {
      probe = activeProbe;
    } else {
      if (activeProbe) activeProbe.superseded = true;
      storageReadinessCache = undefined;
      const created: KFactoryStorageReadinessProbe = {
        database: databasePool,
        connectionString,
        blobConfig,
        superseded: false,
        promise: undefined as never,
      };
      created.promise = runKFactoryStorageReadinessProbe(created);
      storageReadinessProbe = created;
      probe = created;
    }

    const result = await probe.promise;
    if (result === 'available') {
      if (probe.superseded) continue;
      if (
        !kfactoryEnabled() ||
        database !== probe.database ||
        kfactoryBlobConfig() !== probe.blobConfig
      ) {
        continue;
      }
      return 'available';
    }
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

export function hasKFactoryContentForOwner(ownerId: string, versionId: string) {
  return withKFactoryDatabase(db => hasReadyKFactoryContent(db, ownerId, versionId));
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

export function listKFactoryTasksForOwner(
  ownerId: string,
  input?: kfactoryTasks.ListKFactoryTasksInput
) {
  return withKFactoryDatabase(db => kfactoryTasks.listKFactoryTasks(db, ownerId, input));
}

export function listKFactoryTaskTreeForOwner(ownerId: string) {
  return withKFactoryDatabase(async db =>
    kfactoryTasks.listKFactoryTaskTree(db, await kfactoryBlobStore(), ownerId)
  );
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
  return withKFactoryDatabase(db => readKFactoryTaskJournalPage(db, { ownerId, taskId, ...input }));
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

export function getKFactoryDocumentRevisionDownloadMetadataForOwner(
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
) {
  return withKFactoryDatabase(db =>
    kfactoryDocuments.getKFactoryDocumentRevisionDownloadMetadata(
      db,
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
