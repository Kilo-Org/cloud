import 'server-only';

import { attachDatabasePool } from '@vercel/functions';
import { sql } from 'drizzle-orm';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { agentSecretEncryption } from '@/lib/cloud-agent/secret-encryption';
import { canCurrentUserAccessFactory } from '@/lib/admin/admin-permissions';
import { factoryBlobStore } from './blob';
import * as factoryConfigurations from './configurations';
import * as factoryDocuments from './documents';
import * as factoryTasks from './tasks';
import { readFactoryContent } from './content';
import { openFactoryDatabase, type FactoryDatabase } from './database';
import { readFactoryInstructions } from './instructions';
import { readFactoryJournalPage } from './journal';
import {
  bindFactoryConfigurationProfile,
  type FactoryConfigurationProfileInput,
} from './profile-bindings';
import { publishFactoryConfigurationProfile } from './profile-publication';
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
  factoryJournal,
  idempotencyRecords,
  instructionVersions,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from './schema';
import type { FactoryWorkflowDefinition } from './workflows';

export function factoryEnabled() {
  return (
    process.env.FACTORY_ENABLED === 'true' &&
    (process.env.VERCEL !== '1' ||
      (process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production'))
  );
}

type FactoryDatabasePool = ReturnType<typeof openFactoryDatabase> & {
  connectionString: string;
  activeOperations: number;
};

let database: FactoryDatabasePool | undefined;

function closeRetiredPool(retired: FactoryDatabasePool) {
  if (retired === database || retired.activeOperations > 0) return;
  void retired.pool
    .end()
    .catch(() => console.warn('Could not close retired Factory database pool'));
}

async function withFactoryDatabase<T>(operation: (db: FactoryDatabase) => Promise<T>): Promise<T> {
  if (!factoryEnabled()) throw new Error('Factory is disabled');
  const connectionString = await readServerSecret('FACTORY_DATABASE_URL');
  if (database?.connectionString !== connectionString) {
    const previous = database;
    const { db, pool } = openFactoryDatabase(connectionString);
    if (process.env.VERCEL === '1') attachDatabasePool(pool);
    database = { db, pool, connectionString, activeOperations: 0 };
    if (previous) closeRetiredPool(previous);
  }

  const current = database;
  current.activeOperations++;
  try {
    return await operation(current.db);
  } finally {
    current.activeOperations--;
    closeRetiredPool(current);
  }
}

export async function getFactoryAccess(
  userId: string
): Promise<'allowed' | 'denied' | 'unavailable'> {
  if (!factoryEnabled()) return 'denied';
  try {
    if (!(await canCurrentUserAccessFactory(userId))) return 'denied';
    // Check runtime connectivity and read privileges without fetching any user data.
    await withFactoryDatabase(db =>
      db.execute(sql`
        select 1 from ${attemptInstructions} where false
        union all select 1 from ${instructionVersions} where false
        union all select 1 from ${contentVersions} where false
        union all select 1 from ${factoryJournal} where false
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
      `)
    );
    await factoryBlobStore();
    return 'allowed';
  } catch {
    console.warn('Factory access check unavailable');
    return 'unavailable';
  }
}

export function downloadFactoryInstruction(ownerId: string, versionId: string) {
  return withFactoryDatabase(async db =>
    readFactoryInstructions(db, await factoryBlobStore(), ownerId, versionId)
  );
}

export function downloadFactoryContent(ownerId: string, versionId: string) {
  return withFactoryDatabase(async db =>
    readFactoryContent(db, await factoryBlobStore(), ownerId, versionId)
  );
}

export function listFactoryConfigurationsForOwner(ownerId: string) {
  return withFactoryDatabase(db => factoryConfigurations.listFactoryConfigurations(db, ownerId));
}

export function getFactoryConfigurationForOwner(ownerId: string, configurationId: string) {
  return withFactoryDatabase(db =>
    factoryConfigurations.getFactoryConfiguration(db, ownerId, configurationId)
  );
}

export function createFactoryConfigurationForOwner(
  ownerId: string,
  idempotencyKey: string,
  input: { workflow?: FactoryWorkflowDefinition } = {}
) {
  return withFactoryDatabase(async db =>
    factoryConfigurations.createFactoryConfiguration(db, await factoryBlobStore(), {
      ownerId,
      idempotencyKey,
      ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    })
  );
}

export function reviseFactoryConfigurationForOwner(
  ownerId: string,
  configurationId: string,
  input: {
    idempotencyKey: string;
    expectedVersion: number;
    prompt?: string;
    skills?: readonly factoryConfigurations.FactoryConfigurationSkill[];
    workflow?: FactoryWorkflowDefinition | null;
  }
) {
  return withFactoryDatabase(async db =>
    factoryConfigurations.reviseFactoryConfiguration(db, await factoryBlobStore(), {
      ownerId,
      configurationId,
      ...input,
    })
  );
}

export function readFactoryConfigurationRevisionForOwner(
  ownerId: string,
  configurationId: string,
  revisionId: string
) {
  return withFactoryDatabase(async db =>
    factoryConfigurations.readFactoryConfigurationRevision(
      db,
      await factoryBlobStore(),
      ownerId,
      configurationId,
      revisionId
    )
  );
}

export function readFactoryConfigurationJournalForOwner(
  ownerId: string,
  configurationId: string,
  input: { limit?: number; cursor?: string | null }
) {
  return withFactoryDatabase(db =>
    readFactoryJournalPage(db, { ownerId, configurationId, ...input })
  );
}

function cloudProfileStoreForOwner(ownerId: string) {
  return createCloudProfileStore({
    db: cloudDb,
    ownerId,
    encryption: agentSecretEncryption(),
  });
}

export function bindFactoryConfigurationProfileForOwner(
  ownerId: string,
  configurationId: string,
  input: {
    idempotencyKey: string;
    choice: FactoryConfigurationProfileInput;
  }
) {
  return withFactoryDatabase(db =>
    bindFactoryConfigurationProfile({
      db,
      store: cloudProfileStoreForOwner(ownerId),
      ownerId,
      configurationId,
      idempotencyKey: input.idempotencyKey,
      choice: input.choice,
    })
  );
}

export function publishFactoryConfigurationProfileForOwner(
  ownerId: string,
  configurationId: string,
  input: { idempotencyKey: string; revisionId: string }
) {
  return withFactoryDatabase(async db =>
    publishFactoryConfigurationProfile({
      db,
      store: await factoryBlobStore(),
      profileStore: cloudProfileStoreForOwner(ownerId),
      ownerId,
      configurationId,
      idempotencyKey: input.idempotencyKey,
      revisionId: input.revisionId,
    })
  );
}

export function listFactoryTasksForOwner(ownerId: string) {
  return withFactoryDatabase(db => factoryTasks.listFactoryTasks(db, ownerId));
}

export function getFactoryTaskSummaryForOwner(ownerId: string, taskId: string) {
  return withFactoryDatabase(db => factoryTasks.getFactoryTaskSummary(db, ownerId, taskId));
}

export function getFactoryTaskForOwner(ownerId: string, taskId: string) {
  return withFactoryDatabase(async db =>
    factoryTasks.getFactoryTask(db, await factoryBlobStore(), ownerId, taskId)
  );
}

export function createFactoryTaskForOwner(
  ownerId: string,
  idempotencyKey: string,
  input: factoryTasks.CreateFactoryTaskInput
) {
  return withFactoryDatabase(async db =>
    factoryTasks.createFactoryTask(db, await factoryBlobStore(), {
      ownerId,
      idempotencyKey,
      input,
    })
  );
}

export function previewFactoryTaskForOwner(
  ownerId: string,
  taskId: string,
  input: factoryTasks.UpdateFactoryTaskInput
) {
  return withFactoryDatabase(async db =>
    factoryTasks.previewFactoryTask(db, await factoryBlobStore(), {
      ownerId,
      taskId,
      input,
    })
  );
}

export function reviseFactoryTaskForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: factoryTasks.UpdateFactoryTaskInput
) {
  return withFactoryDatabase(async db =>
    factoryTasks.reviseFactoryTask(db, await factoryBlobStore(), {
      ownerId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}

export function readFactoryTaskRevisionForOwner(
  ownerId: string,
  taskId: string,
  revisionId: string
) {
  return withFactoryDatabase(async db =>
    factoryTasks.readFactoryTaskRevision(db, await factoryBlobStore(), ownerId, taskId, revisionId)
  );
}

export function readFactoryTaskJournalForOwner(
  ownerId: string,
  taskId: string,
  input: { limit?: number; cursor?: string | null }
) {
  return withFactoryDatabase(db => readFactoryJournalPage(db, { ownerId, taskId, ...input }));
}

export function listFactoryDocumentsForOwner(
  ownerId: string,
  taskId: string,
  input: factoryDocuments.ListFactoryDocumentsInput
) {
  return withFactoryDatabase(db =>
    factoryDocuments.listFactoryDocuments(db, ownerId, taskId, input)
  );
}

export function getFactoryDocumentForOwner(ownerId: string, taskId: string, documentId: string) {
  return withFactoryDatabase(async db =>
    factoryDocuments.getFactoryDocument(db, await factoryBlobStore(), ownerId, taskId, documentId)
  );
}

export function readFactoryDocumentRevisionForOwner(
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
) {
  return withFactoryDatabase(async db =>
    factoryDocuments.readFactoryDocumentRevision(
      db,
      await factoryBlobStore(),
      ownerId,
      taskId,
      documentId,
      revisionId
    )
  );
}

export function downloadFactoryDocumentRevisionForOwner(
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
) {
  return withFactoryDatabase(async db =>
    factoryDocuments.downloadFactoryDocumentRevision(
      db,
      await factoryBlobStore(),
      ownerId,
      taskId,
      documentId,
      revisionId
    )
  );
}

export function createFactoryDocumentForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: factoryDocuments.CreateFactoryDocumentInput
) {
  return withFactoryDatabase(async db =>
    factoryDocuments.createFactoryDocument(db, await factoryBlobStore(), {
      ownerId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}

export function reviseFactoryDocumentForOwner(
  ownerId: string,
  taskId: string,
  documentId: string,
  idempotencyKey: string,
  input: factoryDocuments.ReviseFactoryDocumentInput
) {
  return withFactoryDatabase(async db =>
    factoryDocuments.reviseFactoryDocument(db, await factoryBlobStore(), {
      ownerId,
      taskId,
      documentId,
      idempotencyKey,
      input,
    })
  );
}

export function retireFactoryDocumentForOwner(
  ownerId: string,
  taskId: string,
  documentId: string,
  idempotencyKey: string,
  input: factoryDocuments.RetireFactoryDocumentInput
) {
  return withFactoryDatabase(db =>
    factoryDocuments.retireFactoryDocument(db, {
      ownerId,
      taskId,
      documentId,
      idempotencyKey,
      input,
    })
  );
}
