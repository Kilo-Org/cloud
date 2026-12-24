import 'server-only';

import { attachDatabasePool } from '@vercel/functions';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  kfactoryBlobStore,
  kfactoryEnabled,
  openKFactoryDatabase,
  type KFactoryBlobStore,
  type KFactoryDatabase,
} from './adapter';
import {
  acceptKFactoryArtifact,
  acknowledgeKFactoryArtifactConsumption,
  getKFactoryArtifact,
  getKFactoryArtifactConsumption,
  getKFactoryArtifactConsumers,
  listKFactoryArtifactConsumptions,
  listKFactoryArtifacts,
  publishKFactoryArtifact,
  recordKFactoryArtifactConsumption,
  withdrawKFactoryArtifact,
  type AcknowledgeKFactoryArtifactConsumptionInput,
  type KFactoryArtifactAcceptanceDecisionInput,
  type ListKFactoryArtifactConsumptionsInput,
  type ListKFactoryArtifactsInput,
  type PublishKFactoryArtifactInput,
  type RecordKFactoryArtifactConsumptionInput,
} from './artifacts';
import {
  createKFactoryContextLink,
  getKFactoryContextLink,
  listKFactoryContextLinks,
  type CreateKFactoryContextLinkInput,
  type ListKFactoryContextLinksInput,
} from './context-links';
import {
  getKFactoryHandoff,
  getKFactoryHandoffRevision,
  getKFactoryUnitDiscovery,
  listKFactoryHandoffs,
  publishKFactoryHandoff,
  type ListKFactoryHandoffsInput,
  type PublishKFactoryHandoffInput,
} from './handoffs';

type KFactoryDatabasePool = ReturnType<typeof openKFactoryDatabase> & {
  connectionString: string;
  activeOperations: number;
};

let database: KFactoryDatabasePool | undefined;

function closeRetiredPool(retired: KFactoryDatabasePool) {
  if (retired === database || retired.activeOperations > 0) return;
  void retired.pool
    .end()
    .catch(() => console.warn('Could not close retired KFactory database pool'));
}

async function withKFactoryDatabase<T>(
  operation: (db: KFactoryDatabase) => Promise<T>
): Promise<T> {
  if (!kfactoryEnabled()) throw new Error('KFactory is disabled');
  const connectionString = await readServerSecret('FACTORY_DATABASE_URL');
  if (database?.connectionString !== connectionString) {
    const previous = database;
    const { db, pool } = openKFactoryDatabase(connectionString);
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

async function withKFactoryStore<T>(
  operation: (db: KFactoryDatabase, store: KFactoryBlobStore) => Promise<T>
): Promise<T> {
  const store = await kfactoryBlobStore();
  return withKFactoryDatabase(db => operation(db, store));
}

export function listKFactoryArtifactsForOwner(
  ownerId: string,
  taskId: string,
  input: ListKFactoryArtifactsInput = {}
) {
  return withKFactoryDatabase(db => listKFactoryArtifacts(db, ownerId, taskId, input));
}

export function getKFactoryArtifactForOwner(
  ownerId: string,
  taskId: string,
  publicationId: string
) {
  return withKFactoryDatabase(db => getKFactoryArtifact(db, ownerId, taskId, publicationId));
}

export function publishKFactoryArtifactForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: PublishKFactoryArtifactInput
) {
  return withKFactoryDatabase(db =>
    publishKFactoryArtifact(db, { ownerId, taskId, idempotencyKey, input })
  );
}

export function acceptKFactoryArtifactForOwner(
  ownerId: string,
  taskId: string,
  publicationId: string,
  idempotencyKey: string,
  input: KFactoryArtifactAcceptanceDecisionInput
) {
  return withKFactoryDatabase(db =>
    acceptKFactoryArtifact(db, { ownerId, taskId, publicationId, idempotencyKey, input })
  );
}

export function withdrawKFactoryArtifactForOwner(
  ownerId: string,
  taskId: string,
  publicationId: string,
  idempotencyKey: string,
  input: KFactoryArtifactAcceptanceDecisionInput
) {
  return withKFactoryDatabase(db =>
    withdrawKFactoryArtifact(db, { ownerId, taskId, publicationId, idempotencyKey, input })
  );
}

export function recordKFactoryArtifactConsumptionForOwner(
  ownerId: string,
  taskId: string,
  publicationId: string,
  idempotencyKey: string,
  input: RecordKFactoryArtifactConsumptionInput
) {
  return withKFactoryDatabase(db =>
    recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId,
      publicationId,
      idempotencyKey,
      input,
    })
  );
}

export function acknowledgeKFactoryArtifactConsumptionForOwner(
  ownerId: string,
  taskId: string,
  consumptionId: string,
  idempotencyKey: string,
  input: AcknowledgeKFactoryArtifactConsumptionInput
) {
  return withKFactoryDatabase(db =>
    acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId,
      consumptionId,
      idempotencyKey,
      input,
    })
  );
}

export function listKFactoryArtifactConsumptionsForOwner(
  ownerId: string,
  taskId: string,
  input: ListKFactoryArtifactConsumptionsInput = {}
) {
  return withKFactoryDatabase(db => listKFactoryArtifactConsumptions(db, ownerId, taskId, input));
}

export function getKFactoryArtifactConsumptionForOwner(
  ownerId: string,
  taskId: string,
  consumptionId: string
) {
  return withKFactoryDatabase(db =>
    getKFactoryArtifactConsumption(db, ownerId, taskId, consumptionId)
  );
}

export function getKFactoryArtifactConsumersForOwner(
  ownerId: string,
  taskId: string,
  publicationId: string,
  input: { affectedOnly?: boolean } = {}
) {
  return withKFactoryDatabase(db =>
    getKFactoryArtifactConsumers(db, ownerId, taskId, publicationId, input)
  );
}

export function publishKFactoryHandoffForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: PublishKFactoryHandoffInput
) {
  return withKFactoryStore((db, store) =>
    publishKFactoryHandoff(db, store, { ownerId, taskId, idempotencyKey, input })
  );
}

export function listKFactoryHandoffsForOwner(
  ownerId: string,
  taskId: string,
  input: ListKFactoryHandoffsInput = {}
) {
  return withKFactoryDatabase(db => listKFactoryHandoffs(db, ownerId, taskId, input));
}

export function getKFactoryHandoffForOwner(ownerId: string, taskId: string, handoffId: string) {
  return withKFactoryStore((db, store) =>
    getKFactoryHandoff(db, store, ownerId, taskId, handoffId)
  );
}

export function getKFactoryHandoffRevisionForOwner(
  ownerId: string,
  taskId: string,
  handoffId: string,
  revisionId: string
) {
  return withKFactoryStore((db, store) =>
    getKFactoryHandoffRevision(db, store, ownerId, taskId, handoffId, revisionId)
  );
}

export function getKFactoryUnitDiscoveryForOwner(ownerId: string, taskId: string, unitId: string) {
  return withKFactoryDatabase(db => getKFactoryUnitDiscovery(db, ownerId, taskId, unitId));
}

export function createKFactoryContextLinkForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: CreateKFactoryContextLinkInput
) {
  return withKFactoryDatabase(db =>
    createKFactoryContextLink(db, { ownerId, taskId, idempotencyKey, input })
  );
}

export function listKFactoryContextLinksForOwner(
  ownerId: string,
  taskId: string,
  input: ListKFactoryContextLinksInput = {}
) {
  return withKFactoryDatabase(db => listKFactoryContextLinks(db, ownerId, taskId, input));
}

export function getKFactoryContextLinkForOwner(ownerId: string, taskId: string, linkId: string) {
  return withKFactoryDatabase(db => getKFactoryContextLink(db, ownerId, taskId, linkId));
}
