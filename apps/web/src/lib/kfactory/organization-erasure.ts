import 'server-only';
import {
  KFACTORY_ORGANIZATION_ERASURE_MALFORMED_ERROR,
  claimDueKFactoryOrganizationErasures,
  deleteKFactoryOrganizationErasure,
  kfactoryOrganizationErasureOutboxId,
  markInviteEmailFailed,
  markInviteEmailRetry,
  rearmFailedKFactoryOrganizationErasures,
  reclaimStaleKFactoryOrganizationErasures,
  releaseKFactoryOrganizationErasureClaim,
} from '@kilocode/db/external-side-effect-outbox';
import type { KFactoryOrganizationErasureOutboxPayload } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kfactoryBlobStore } from './blob';
import { kfactorySafeErrorFields } from './database';
import { invalidateKFactoryTaskContentReads } from './task-content-reads';
import {
  countKFactoryOwnerBlobRows,
  eraseKFactoryOwnerData,
  isKFactoryBlobMissingError,
  listKFactoryOwnerBlobBatch,
  type KFactoryErasureCursor,
} from './erasure';
import { withKFactoryDatabase } from './runtime';
import { canonicalKFactoryOrganizationId, kfactoryOrganizationOwnerId } from './workspace';

const DEFAULT_CLAIM_LIMIT = 100;
const DEFAULT_DEADLINE_MS = 30_000;
const ERASURE_BATCH_SIZE = 100;

export type KFactoryOrganizationErasureSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

class KFactoryOrganizationErasureDeadlineError extends Error {}

export function isKFactoryOrganizationErasurePayload(
  value: unknown
): value is KFactoryOrganizationErasureOutboxPayload {
  if (typeof value !== 'object' || value === null) return false;
  const organizationId = (value as Record<string, unknown>).organizationId;
  return (
    typeof organizationId === 'string' && canonicalKFactoryOrganizationId(organizationId) !== null
  );
}

function nextCursor(
  batch: Awaited<ReturnType<typeof listKFactoryOwnerBlobBatch>>
): KFactoryErasureCursor | undefined {
  if (batch.lastCursor) return batch.lastCursor;
  const last = batch.rows[batch.rows.length - 1];
  return last ? { kind: last.kind, createdAt: last.createdAt, id: last.id } : undefined;
}

/**
 * Erases one organization's KFactory workspace: delete only blobs referenced
 * by that workspace, then erase only that workspace's rows. Missing blobs are
 * ignored so retries are idempotent; a deadline stop keeps the outbox row for
 * the next cron pass without consuming an attempt.
 */
export async function eraseKFactoryOrganizationWorkspace(
  organizationId: string,
  deadlineAt: number = Number.POSITIVE_INFINITY
): Promise<void> {
  if (Date.now() >= deadlineAt) {
    throw new KFactoryOrganizationErasureDeadlineError();
  }
  const ownerId = kfactoryOrganizationOwnerId(organizationId);
  await withKFactoryDatabase(async factoryDb => {
    const store = await kfactoryBlobStore();
    let cursor: KFactoryErasureCursor | undefined;
    while (true) {
      const batch = await listKFactoryOwnerBlobBatch(
        factoryDb,
        ownerId,
        cursor,
        ERASURE_BATCH_SIZE
      );
      if (batch.rows.length === 0) break;
      for (const row of batch.rows) {
        if (Date.now() >= deadlineAt) {
          throw new KFactoryOrganizationErasureDeadlineError();
        }
        try {
          invalidateKFactoryTaskContentReads({ store, ownerId, objectKey: row.objectKey });
          await store.delete(row.objectKey);
        } catch (error) {
          if (!isKFactoryBlobMissingError(error)) throw error;
        }
      }
      const following = nextCursor(batch);
      if (!following) break;
      cursor = following;
    }

    if (Date.now() >= deadlineAt) {
      throw new KFactoryOrganizationErasureDeadlineError();
    }
    await eraseKFactoryOwnerData(factoryDb, ownerId);
    const remaining = await countKFactoryOwnerBlobRows(factoryDb, ownerId);
    if (remaining !== 0) {
      throw new Error('KFactory organization workspace rows remain after erasure');
    }
  });
}

/**
 * Cron drainer for durable organization KFactory workspace erasure rows
 * enqueued atomically with organization deletion. Claims are fenced so
 * concurrent drainers never process the same row.
 */
export async function dispatchQueuedKFactoryOrganizationErasures(
  params: { limit?: number; deadlineMs?: number } = {}
): Promise<KFactoryOrganizationErasureSummary> {
  const [reclaimedRows, rearmedRows] = await Promise.all([
    reclaimStaleKFactoryOrganizationErasures(db),
    rearmFailedKFactoryOrganizationErasures(db),
  ]);
  const requestedLimit = params.limit ?? DEFAULT_CLAIM_LIMIT;
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.floor(requestedLimit))
    : DEFAULT_CLAIM_LIMIT;
  const deadlineAt = params.deadlineMs ?? Date.now() + DEFAULT_DEADLINE_MS;
  const summary: KFactoryOrganizationErasureSummary = {
    reclaimed: reclaimedRows.length + rearmedRows.length,
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
  };

  let remaining = limit;
  while (remaining > 0 && Date.now() < deadlineAt) {
    const rows = await claimDueKFactoryOrganizationErasures(db, remaining);
    if (rows.length === 0) break;
    summary.claimed += rows.length;
    remaining -= rows.length;

    for (const row of rows) {
      const claimedAt = row.claimed_at;
      if (Date.now() >= deadlineAt) {
        if (claimedAt) {
          const released = await releaseKFactoryOrganizationErasureClaim(db, {
            id: row.id,
            claimedAt,
          });
          if (released) summary.retried += 1;
        }
        continue;
      }
      const payload = row.payload;
      if (
        !claimedAt ||
        !isKFactoryOrganizationErasurePayload(payload) ||
        row.invitation_id !== kfactoryOrganizationErasureOutboxId(payload.organizationId)
      ) {
        if (claimedAt) {
          const failed = await markInviteEmailFailed(db, {
            id: row.id,
            claimedAt,
            error: KFACTORY_ORGANIZATION_ERASURE_MALFORMED_ERROR,
          });
          if (failed) summary.failed += 1;
        } else {
          summary.failed += 1;
        }
        continue;
      }

      const organizationId = payload.organizationId;
      try {
        await eraseKFactoryOrganizationWorkspace(organizationId, deadlineAt);
        await deleteKFactoryOrganizationErasure(db, organizationId);
        summary.delivered += 1;
      } catch (error) {
        if (error instanceof KFactoryOrganizationErasureDeadlineError || Date.now() >= deadlineAt) {
          const released = await releaseKFactoryOrganizationErasureClaim(db, {
            id: row.id,
            claimedAt,
          });
          if (released) summary.retried += 1;
        } else {
          const retry = await markInviteEmailRetry(db, {
            id: row.id,
            claimedAt,
            error: 'kfactory_organization_erasure_failed',
          });
          if (retry?.outcome === 'failed') summary.failed += 1;
          else if (retry) summary.retried += 1;
        }
        console.warn('KFactory organization erasure deferred', kfactorySafeErrorFields(error));
      }
    }
  }

  return summary;
}
