import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { KFactoryBlobConfigurationError, type KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { openKFactoryDatabase, type KFactoryDatabase } from '@/lib/kfactory/database';
import {
  artifactAcknowledgments,
  artifactAcceptances,
  artifactConsumptions,
  artifactPublications,
  contextLinks,
  handoffRevisionOutputs,
  handoffRevisions,
  handoffs,
} from '@/lib/kfactory/handoff-schema';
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
  idempotencyRecords,
  instructionVersions,
  kfactoryAccessGrants,
  kfactoryJournal,
  kfactoryMessages,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from '@/lib/kfactory/schema';
import { manualAssertions } from '@/lib/kfactory/transition-schema';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';
import type { DeletionHandler } from '@/lib/user/deletion-queue/handlers/common';
import {
  configurationMissing,
  continueIfLowTime,
  incrementProcessed,
  providerAbortSignal,
} from '@/lib/user/deletion-queue/handlers/common';

const RETRYABLE_SQLSTATES = new Set(['57014', '55P03', '40001', '40P01']);
const TRANSIENT_SECRET_READ_REASONS = new Set(['unavailable', 'transport', 'load']);
// Keep both limits below openKFactoryDatabase's 4s client query_timeout so
// PostgreSQL returns SQLSTATE 57014/55P03 before pg aborts without a SQLSTATE.
const KFACTORY_STATEMENT_TIMEOUT_MS = 3_000;
const KFACTORY_LOCK_TIMEOUT_MS = 2_000;

function batchTimeoutSql() {
  return sql.raw(
    `SET LOCAL statement_timeout = '${KFACTORY_STATEMENT_TIMEOUT_MS}'; SET LOCAL lock_timeout = '${KFACTORY_LOCK_TIMEOUT_MS}'`
  );
}

function isBlobConfigurationError(error: unknown): boolean {
  return (
    error instanceof KFactoryBlobConfigurationError ||
    (error instanceof Error && error.name === 'KFactoryBlobConfigurationError')
  );
}

function isRetryableDatabaseError(error: unknown): boolean {
  const code = getPostgresErrorCode(error);
  if (code && RETRYABLE_SQLSTATES.has(code)) return true;
  // pg's client-side query_timeout cancels the query without a SQLSTATE.
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { message?: unknown; cause?: unknown };
    if (candidate.message === 'Query read timeout') return true;
    current = candidate.cause;
  }
  return false;
}

const MISSING_OBJECT_ERROR_NAMES = new Set([
  'blobnotfounderror',
  'blobnotfound',
  'nosuchkey',
  'notfound',
  'notfoundexception',
]);
const MISSING_OBJECT_ERROR_MESSAGES = new Set([
  'vercel blob: the requested blob does not exist',
  'the requested blob does not exist',
  'blob not found',
]);

function isMissingBlobError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    name?: string;
    code?: string;
    message?: string;
    constructor?: { name?: string };
  };
  // Only treat exact missing-object errors as already deleted. Store, credential,
  // and token errors (for example BlobStoreNotFoundError) must retry so we never
  // discard object_key rows while the private blob may still exist.
  const identifiers = [candidate.name, candidate.code, candidate.constructor?.name]
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.toLowerCase());
  if (identifiers.some(identifier => MISSING_OBJECT_ERROR_NAMES.has(identifier))) return true;
  const message =
    typeof candidate.message === 'string' ? candidate.message.trim().toLowerCase() : '';
  return MISSING_OBJECT_ERROR_MESSAGES.has(message);
}

async function deleteTaskBatch(
  factoryDb: KFactoryDatabase,
  userId: string,
  taskIds: string[]
): Promise<number> {
  return factoryDb.transaction(async tx => {
    await tx.execute(batchTimeoutSql());
    let deleted = 0;
    deleted +=
      (
        await tx
          .delete(artifactAcknowledgments)
          .where(inArray(artifactAcknowledgments.taskId, taskIds))
      ).rowCount ?? 0;
    deleted +=
      (await tx.delete(artifactConsumptions).where(inArray(artifactConsumptions.taskId, taskIds)))
        .rowCount ?? 0;
    deleted +=
      (await tx.delete(artifactAcceptances).where(inArray(artifactAcceptances.taskId, taskIds)))
        .rowCount ?? 0;
    deleted +=
      (
        await tx
          .delete(handoffRevisionOutputs)
          .where(inArray(handoffRevisionOutputs.taskId, taskIds))
      ).rowCount ?? 0;
    deleted +=
      (await tx.delete(contextLinks).where(inArray(contextLinks.taskId, taskIds))).rowCount ?? 0;
    deleted +=
      (await tx.delete(manualAssertions).where(inArray(manualAssertions.taskId, taskIds)))
        .rowCount ?? 0;
    deleted +=
      (await tx.delete(handoffRevisions).where(inArray(handoffRevisions.taskId, taskIds)))
        .rowCount ?? 0;
    deleted += (await tx.delete(handoffs).where(inArray(handoffs.taskId, taskIds))).rowCount ?? 0;
    deleted +=
      (await tx.delete(artifactPublications).where(inArray(artifactPublications.taskId, taskIds)))
        .rowCount ?? 0;
    // Self-referencing rows are removed in one statement so PostgreSQL checks
    // foreign keys after the full owner/task set is gone.
    deleted +=
      (await tx.delete(kfactoryMessages).where(inArray(kfactoryMessages.taskId, taskIds)))
        .rowCount ?? 0;
    deleted +=
      (await tx.delete(documentRevisions).where(inArray(documentRevisions.taskId, taskIds)))
        .rowCount ?? 0;
    deleted += (await tx.delete(documents).where(inArray(documents.taskId, taskIds))).rowCount ?? 0;

    const revisionRows = await tx
      .select({ id: taskRevisions.id })
      .from(taskRevisions)
      .where(inArray(taskRevisions.taskId, taskIds));
    const revisionIds = revisionRows.map(row => row.id);
    if (revisionIds.length > 0) {
      deleted +=
        (
          await tx
            .delete(taskRevisionUnitConditions)
            .where(inArray(taskRevisionUnitConditions.revisionId, revisionIds))
        ).rowCount ?? 0;
      deleted +=
        (
          await tx
            .delete(taskRevisionUnitChecklist)
            .where(inArray(taskRevisionUnitChecklist.revisionId, revisionIds))
        ).rowCount ?? 0;
      deleted +=
        (
          await tx
            .delete(taskRevisionUnits)
            .where(inArray(taskRevisionUnits.revisionId, revisionIds))
        ).rowCount ?? 0;
      deleted +=
        (
          await tx
            .delete(taskRevisionMilestones)
            .where(inArray(taskRevisionMilestones.revisionId, revisionIds))
        ).rowCount ?? 0;
    }
    deleted +=
      (await tx.delete(taskRevisions).where(inArray(taskRevisions.taskId, taskIds))).rowCount ?? 0;
    deleted +=
      (await tx.delete(tasks).where(and(inArray(tasks.id, taskIds), eq(tasks.ownerId, userId))))
        .rowCount ?? 0;
    return deleted;
  });
}

async function deleteConfigurationBatch(
  factoryDb: KFactoryDatabase,
  userId: string,
  configurationIds: string[]
): Promise<number> {
  return factoryDb.transaction(async tx => {
    await tx.execute(batchTimeoutSql());
    let deleted = 0;
    deleted +=
      (
        await tx
          .delete(configurationProfileManagedItems)
          .where(inArray(configurationProfileManagedItems.configurationId, configurationIds))
      ).rowCount ?? 0;
    deleted +=
      (
        await tx
          .delete(configurationProfilePublications)
          .where(inArray(configurationProfilePublications.configurationId, configurationIds))
      ).rowCount ?? 0;
    deleted +=
      (
        await tx
          .delete(configurationProfileBindings)
          .where(inArray(configurationProfileBindings.configurationId, configurationIds))
      ).rowCount ?? 0;

    const revisionRows = await tx
      .select({ id: configurationRevisions.id })
      .from(configurationRevisions)
      .where(inArray(configurationRevisions.configurationId, configurationIds));
    const revisionIds = revisionRows.map(row => row.id);
    if (revisionIds.length > 0) {
      deleted +=
        (
          await tx
            .delete(configurationRevisionSkills)
            .where(inArray(configurationRevisionSkills.revisionId, revisionIds))
        ).rowCount ?? 0;
    }
    deleted +=
      (
        await tx
          .delete(configurationRevisions)
          .where(inArray(configurationRevisions.configurationId, configurationIds))
      ).rowCount ?? 0;
    deleted +=
      (
        await tx
          .delete(configurations)
          .where(
            and(inArray(configurations.id, configurationIds), eq(configurations.ownerId, userId))
          )
      ).rowCount ?? 0;
    return deleted;
  });
}

async function deleteBlobKeys(
  store: KFactoryBlobStore,
  keys: string[],
  context: DeletionHandlerContext,
  progress: UserDeletionTaskProgress
): Promise<DeletionHandlerOutcome | null> {
  for (const key of keys) {
    const stop = continueIfLowTime(context, progress);
    if (stop) return stop;
    try {
      await store.delete(key, { signal: providerAbortSignal(context) });
    } catch (error) {
      if (!isMissingBlobError(error)) {
        const afterError = continueIfLowTime(context, progress);
        if (afterError) return afterError;
        return {
          kind: 'retry',
          errorCode: 'factory_blob_delete_failed',
          httpStatusClass: 'error',
          progress,
        };
      }
    }
  }
  return null;
}

async function resolveBlobStore(
  progress: UserDeletionTaskProgress
): Promise<{ store: KFactoryBlobStore } | { outcome: DeletionHandlerOutcome }> {
  try {
    return { store: await kfactoryBlobStore() };
  } catch (error) {
    if (isBlobConfigurationError(error)) {
      return { outcome: configurationMissing(progress) };
    }
    return {
      outcome: {
        kind: 'retry',
        errorCode: 'factory_blob_store_unavailable',
        httpStatusClass: 'error',
        progress,
      },
    };
  }
}

export const handleFactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  let progress = step.progress_json;
  const startedEmpty = (progress.processed_count ?? 0) === 0;
  const stop = continueIfLowTime(context, progress);
  if (stop) return stop;

  let connectionString: string;
  try {
    connectionString = (await readServerSecret('FACTORY_DELETION_DATABASE_URL')).trim();
  } catch (error) {
    if (TRANSIENT_SECRET_READ_REASONS.has(stsSecretReadFailureReason(error))) {
      return {
        kind: 'retry',
        errorCode: 'factory_database_unavailable',
        httpStatusClass: 'error',
        progress,
      };
    }
    return configurationMissing(progress);
  }
  if (!connectionString) return configurationMissing(progress);

  let opened: ReturnType<typeof openKFactoryDatabase>;
  try {
    opened = openKFactoryDatabase(connectionString);
  } catch {
    return configurationMissing(progress);
  }

  const factoryDb = opened.db;
  const batchSize = USER_DELETION_RESOURCE_BATCH_SIZE;
  let blobStore: KFactoryBlobStore | undefined;

  try {
    while (true) {
      const stop = continueIfLowTime(context, progress);
      if (stop) return stop;

      const taskRows = await factoryDb
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.ownerId, userId))
        .limit(batchSize);
      if (taskRows.length > 0) {
        const deleted = await deleteTaskBatch(
          factoryDb,
          userId,
          taskRows.map(row => row.id)
        );
        progress = incrementProcessed(progress, deleted);
        continue;
      }

      const configurationRows = await factoryDb
        .select({ id: configurations.id })
        .from(configurations)
        .where(eq(configurations.ownerId, userId))
        .limit(batchSize);
      if (configurationRows.length > 0) {
        const deleted = await deleteConfigurationBatch(
          factoryDb,
          userId,
          configurationRows.map(row => row.id)
        );
        progress = incrementProcessed(progress, deleted);
        continue;
      }

      const journalRows = await factoryDb
        .select({ id: kfactoryJournal.id })
        .from(kfactoryJournal)
        .where(eq(kfactoryJournal.ownerId, userId))
        .limit(batchSize);
      if (journalRows.length > 0) {
        const result = await factoryDb.delete(kfactoryJournal).where(
          and(
            inArray(
              kfactoryJournal.id,
              journalRows.map(row => row.id)
            ),
            eq(kfactoryJournal.ownerId, userId)
          )
        );
        progress = incrementProcessed(progress, result.rowCount ?? journalRows.length);
        continue;
      }

      const idempotencyRows = await factoryDb
        .select({ scope: idempotencyRecords.scope, key: idempotencyRecords.key })
        .from(idempotencyRecords)
        .where(eq(idempotencyRecords.ownerId, userId))
        .limit(batchSize);
      if (idempotencyRows.length > 0) {
        const matchRows = idempotencyRows.map(row =>
          and(eq(idempotencyRecords.scope, row.scope), eq(idempotencyRecords.key, row.key))
        );
        const result = await factoryDb
          .delete(idempotencyRecords)
          .where(and(eq(idempotencyRecords.ownerId, userId), or(...matchRows)));
        progress = incrementProcessed(progress, result.rowCount ?? idempotencyRows.length);
        continue;
      }

      const accessGrantResult = await factoryDb
        .delete(kfactoryAccessGrants)
        .where(eq(kfactoryAccessGrants.userId, userId));
      if ((accessGrantResult.rowCount ?? 0) > 0) {
        progress = incrementProcessed(progress, accessGrantResult.rowCount ?? 1);
        continue;
      }

      const contentRows = await factoryDb
        .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, userId))
        .limit(batchSize);
      if (contentRows.length > 0) {
        if (!blobStore) {
          const resolved = await resolveBlobStore(progress);
          if ('outcome' in resolved) return resolved.outcome;
          blobStore = resolved.store;
        }
        const blobOutcome = await deleteBlobKeys(
          blobStore,
          contentRows.map(row => row.objectKey),
          context,
          progress
        );
        if (blobOutcome) return blobOutcome;
        const afterBlobs = continueIfLowTime(context, progress);
        if (afterBlobs) return afterBlobs;
        const ids = contentRows.map(row => row.id);
        const result = await factoryDb
          .delete(contentVersions)
          .where(and(inArray(contentVersions.id, ids), eq(contentVersions.ownerId, userId)));
        progress = incrementProcessed(progress, result.rowCount ?? ids.length);
        continue;
      }

      const instructionRows = await factoryDb
        .select({ id: instructionVersions.id, objectKey: instructionVersions.objectKey })
        .from(instructionVersions)
        .where(eq(instructionVersions.ownerId, userId))
        .limit(batchSize);
      if (instructionRows.length > 0) {
        if (!blobStore) {
          const resolved = await resolveBlobStore(progress);
          if ('outcome' in resolved) return resolved.outcome;
          blobStore = resolved.store;
        }
        const blobOutcome = await deleteBlobKeys(
          blobStore,
          instructionRows.map(row => row.objectKey),
          context,
          progress
        );
        if (blobOutcome) return blobOutcome;
        const afterBlobs = continueIfLowTime(context, progress);
        if (afterBlobs) return afterBlobs;
        const ids = instructionRows.map(row => row.id);
        const deleted = await factoryDb.transaction(async tx => {
          await tx.execute(batchTimeoutSql());
          await tx.delete(attemptInstructions).where(inArray(attemptInstructions.versionId, ids));
          const result = await tx
            .delete(instructionVersions)
            .where(
              and(inArray(instructionVersions.id, ids), eq(instructionVersions.ownerId, userId))
            );
          return result.rowCount ?? ids.length;
        });
        progress = incrementProcessed(progress, deleted);
        continue;
      }

      return startedEmpty && (progress.processed_count ?? 0) === 0
        ? { kind: 'not_applicable' }
        : { kind: 'succeeded', progress };
    }
  } catch (error) {
    if (isRetryableDatabaseError(error)) {
      return {
        kind: 'retry',
        errorCode: 'factory_data_db_retry',
        httpStatusClass: 'error',
        progress,
      };
    }
    throw error;
  } finally {
    await opened.pool.end().catch(() => undefined);
  }
};
