import 'server-only';

import { kfactoryBlobStore } from './blob';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
import { withKFactoryDatabase } from './runtime';
import {
  acceptKFactoryArtifact,
  acknowledgeKFactoryArtifactConsumption,
  getKFactoryArtifact,
  getKFactoryArtifactConsumption,
  getKFactoryArtifactConsumers,
  getKFactoryArtifactConsumersBatch,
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

async function withKFactoryStore<T>(
  operation: (db: KFactoryDatabase, store: KFactoryBlobStore) => Promise<T>
): Promise<T> {
  return withKFactoryDatabase(async db => operation(db, await kfactoryBlobStore()));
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
  actorUserId: string,
  taskId: string,
  idempotencyKey: string,
  input: PublishKFactoryArtifactInput
) {
  return withKFactoryDatabase(db =>
    publishKFactoryArtifact(db, { ownerId, actorUserId, taskId, idempotencyKey, input })
  );
}

export function acceptKFactoryArtifactForOwner(
  ownerId: string,
  actorUserId: string,
  taskId: string,
  publicationId: string,
  idempotencyKey: string,
  input: KFactoryArtifactAcceptanceDecisionInput
) {
  return withKFactoryDatabase(db =>
    acceptKFactoryArtifact(db, {
      ownerId,
      actorUserId,
      taskId,
      publicationId,
      idempotencyKey,
      input,
    })
  );
}

export function withdrawKFactoryArtifactForOwner(
  ownerId: string,
  actorUserId: string,
  taskId: string,
  publicationId: string,
  idempotencyKey: string,
  input: KFactoryArtifactAcceptanceDecisionInput
) {
  return withKFactoryDatabase(db =>
    withdrawKFactoryArtifact(db, {
      ownerId,
      actorUserId,
      taskId,
      publicationId,
      idempotencyKey,
      input,
    })
  );
}

export function recordKFactoryArtifactConsumptionForOwner(
  ownerId: string,
  actorUserId: string,
  taskId: string,
  publicationId: string,
  idempotencyKey: string,
  input: RecordKFactoryArtifactConsumptionInput
) {
  return withKFactoryDatabase(db =>
    recordKFactoryArtifactConsumption(db, {
      ownerId,
      actorUserId,
      taskId,
      publicationId,
      idempotencyKey,
      input,
    })
  );
}

export function acknowledgeKFactoryArtifactConsumptionForOwner(
  ownerId: string,
  actorUserId: string,
  taskId: string,
  consumptionId: string,
  idempotencyKey: string,
  input: AcknowledgeKFactoryArtifactConsumptionInput
) {
  return withKFactoryDatabase(db =>
    acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      actorUserId,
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

export function getKFactoryArtifactConsumersBatchForOwner(
  ownerId: string,
  taskId: string,
  publicationIds: readonly string[],
  input: { affectedOnly?: boolean } = {}
) {
  return withKFactoryDatabase(db =>
    getKFactoryArtifactConsumersBatch(db, ownerId, taskId, publicationIds, input)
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
  actorUserId: string,
  taskId: string,
  idempotencyKey: string,
  input: PublishKFactoryHandoffInput
) {
  return withKFactoryStore((db, store) =>
    publishKFactoryHandoff(db, store, { ownerId, actorUserId, taskId, idempotencyKey, input })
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
  actorUserId: string,
  taskId: string,
  idempotencyKey: string,
  input: CreateKFactoryContextLinkInput
) {
  return withKFactoryDatabase(db =>
    createKFactoryContextLink(db, { ownerId, actorUserId, taskId, idempotencyKey, input })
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
