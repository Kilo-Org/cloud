import { and, asc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import pLimit from 'p-limit';
import { kilocode_users, user_deletion_requests, user_deletion_steps } from '@kilocode/db/schema';
import {
  UserDeletionAuditEventType,
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import {
  SOFT_DELETED_BLOCK_REASON_PREFIX,
  createSoftDeletedEmail,
} from '@kilocode/db/user-soft-delete-reasons';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  assertNoLiveSubscriptionsForSoftDelete,
  findLiveSoftDeleteSubscriptions,
  SoftDeletePreconditionError,
} from '@/lib/user';
import {
  writeDeletionAudit,
  writeDeletionAudits,
  type AuditWrite,
} from '@/lib/user/deletion-queue/deletion-audit';
import { catalogForVersion } from '@/lib/user/deletion-queue/deletion-catalog';
import { USER_DELETION_ID_ONLY_CATALOG_VERSION } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  deletionAdvisoryLockKey,
  hmacDeletionEmail,
  hmacResourceRef,
  readDeletionHmacKey,
} from '@/lib/user/deletion-queue/deletion-hmac';
import {
  acquireAdvisoryLocks,
  chunks,
  sortedAdvisoryLockKeys,
} from '@/lib/user/deletion-queue/deletion-enqueue';
import { normalizeDeletionEmail } from '@/lib/user/deletion-queue/deletion-intake';
import { ACTIVE_REQUEST_STATUSES } from '@/lib/user/deletion-queue/deletion-types';

const BACKFILL_CODE = 'user_id_only_backfill_2026_08_26';

export type BackfillResult =
  | { status: 'eligible' }
  | { status: 'enqueued'; requestId: string }
  | { status: 'existing'; requestId: string; requestStatus: UserDeletionRequestStatus }
  | { status: 'refused'; code: string; requestId?: string };

export type HistoricalEnqueueResult = BackfillResult | { status: 'failed' };

type PreviewItem = {
  userId: string;
  syntheticEmail: string;
  targetEmailHmac: string;
  proofRef: string;
};

type PreviewCandidate = { index: number; item: PreviewItem; userId: string };

type HistoricalUser = {
  id: string;
  google_user_email: string;
  blocked_reason: string | null;
  is_bot: boolean;
};

type AdminCheckExecutor = Pick<typeof db, 'select'> | DrizzleTransaction;

async function isActiveDeletionAdmin(
  executor: AdminCheckExecutor,
  adminUserId: string
): Promise<boolean> {
  const [admin] = await executor
    .select({
      is_admin: kilocode_users.is_admin,
      is_super_admin: kilocode_users.is_super_admin,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, adminUserId))
    .limit(1);
  if (!admin || (!admin.is_admin && !admin.is_super_admin) || isBlockedAccount(admin)) {
    return false;
  }
  return true;
}

async function preparePreviewItems(userIds: string[], hmacKey: Buffer): Promise<PreviewItem[]> {
  return Promise.all(
    userIds.map(async userId => {
      const syntheticEmail = createSoftDeletedEmail(userId);
      const email = normalizeDeletionEmail(syntheticEmail);
      const targetEmailHmac = await hmacDeletionEmail(email, hmacKey);
      const proofRef = `${BACKFILL_CODE}:${await hmacResourceRef(
        `${BACKFILL_CODE}:${userId}`,
        hmacKey
      )}`;
      return { userId, syntheticEmail, targetEmailHmac, proofRef };
    })
  );
}

function classifyHistoricalUser(
  user: HistoricalUser | undefined,
  item: Pick<PreviewItem, 'userId' | 'syntheticEmail'>
): { accepted: true; user: HistoricalUser } | { accepted: false; result: BackfillResult } {
  if (!user) {
    return { accepted: false, result: { status: 'refused', code: 'user_not_found' } };
  }
  if (
    user.google_user_email !== item.syntheticEmail ||
    !user.blocked_reason?.startsWith(SOFT_DELETED_BLOCK_REASON_PREFIX)
  ) {
    return {
      accepted: false,
      result: { status: 'refused', code: 'not_canonical_soft_deleted_user' },
    };
  }
  if (user.is_bot) {
    return { accepted: false, result: { status: 'refused', code: 'protected_bot' } };
  }
  const timestamp = user.blocked_reason.slice(SOFT_DELETED_BLOCK_REASON_PREFIX.length);
  const deletedAt = new Date(timestamp);
  if (Number.isNaN(deletedAt.getTime()) || deletedAt.toISOString() !== timestamp) {
    return {
      accepted: false,
      result: { status: 'refused', code: 'invalid_deletion_timestamp' },
    };
  }
  return { accepted: true, user };
}

async function resolveHistoricalCandidates(
  executor: AdminCheckExecutor,
  items: PreviewItem[],
  usersById: Map<string, HistoricalUser>,
  results: HistoricalEnqueueResult[]
): Promise<PreviewCandidate[]> {
  const pendingExisting: PreviewCandidate[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const classified = classifyHistoricalUser(usersById.get(item.userId), item);
    if (!classified.accepted) {
      results[index] = classified.result;
      continue;
    }
    pendingExisting.push({ index, item, userId: classified.user.id });
  }

  const existingByKey = new Map<
    string,
    {
      id: string;
      status: UserDeletionRequestStatus;
      target_email_hmac: string | null;
      cloud_subject_proof_ref: string | null;
    }
  >();
  if (pendingExisting.length > 0) {
    const existingRows = await executor
      .select({
        id: user_deletion_requests.id,
        status: user_deletion_requests.status,
        target_email_hmac: user_deletion_requests.target_email_hmac,
        cloud_subject_proof_ref: user_deletion_requests.cloud_subject_proof_ref,
      })
      .from(user_deletion_requests)
      .where(
        and(
          eq(user_deletion_requests.catalog_version, USER_DELETION_ID_ONLY_CATALOG_VERSION),
          or(
            ...pendingExisting.map(({ item }) =>
              and(
                eq(user_deletion_requests.target_email_hmac, item.targetEmailHmac),
                eq(user_deletion_requests.cloud_subject_proof_ref, item.proofRef)
              )
            )
          )
        )
      );
    for (const row of existingRows) {
      if (!row.target_email_hmac || !row.cloud_subject_proof_ref) continue;
      const key = `${row.target_email_hmac}\0${row.cloud_subject_proof_ref}`;
      if (!existingByKey.has(key)) existingByKey.set(key, row);
    }
  }

  const pendingActive: PreviewCandidate[] = [];
  for (const pending of pendingExisting) {
    const existing = existingByKey.get(`${pending.item.targetEmailHmac}\0${pending.item.proofRef}`);
    if (existing) {
      results[pending.index] = {
        status: 'existing',
        requestId: existing.id,
        requestStatus: existing.status,
      };
    } else {
      pendingActive.push(pending);
    }
  }

  if (pendingActive.length === 0) return [];

  const activeUserIds = [...new Set(pendingActive.map(pending => pending.userId))];
  const activeHmacs = [...new Set(pendingActive.map(pending => pending.item.targetEmailHmac))];
  const activeConditions: SQL[] = [
    inArray(user_deletion_requests.user_id, activeUserIds),
    inArray(user_deletion_requests.target_email_hmac, activeHmacs),
  ];
  const activeRows = await executor
    .select({
      id: user_deletion_requests.id,
      user_id: user_deletion_requests.user_id,
      target_email_hmac: user_deletion_requests.target_email_hmac,
    })
    .from(user_deletion_requests)
    .where(
      and(inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES), or(...activeConditions))
    );
  const activeByUserId = new Map<string, string>();
  const activeByHmac = new Map<string, string>();
  for (const row of activeRows) {
    if (row.user_id && !activeByUserId.has(row.user_id)) {
      activeByUserId.set(row.user_id, row.id);
    }
    if (row.target_email_hmac && !activeByHmac.has(row.target_email_hmac)) {
      activeByHmac.set(row.target_email_hmac, row.id);
    }
  }

  const pendingSubscriptions: PreviewCandidate[] = [];
  for (const pending of pendingActive) {
    const active =
      activeByUserId.get(pending.userId) ?? activeByHmac.get(pending.item.targetEmailHmac);
    if (active) {
      results[pending.index] = {
        status: 'refused',
        code: 'active_deletion_request',
        requestId: active,
      };
    } else {
      pendingSubscriptions.push(pending);
    }
  }
  return pendingSubscriptions;
}

export async function enqueueHistoricalUserDeletion(params: {
  userId: string;
  adminUserId: string;
  execute?: boolean;
}): Promise<BackfillResult> {
  const hmacKey = await readDeletionHmacKey();
  return enqueueHistoricalUserDeletionWithKey(params, hmacKey);
}

async function enqueueHistoricalUserDeletionWithKey(
  params: {
    userId: string;
    adminUserId: string;
    execute?: boolean;
  },
  hmacKey: Buffer
): Promise<BackfillResult> {
  const syntheticEmail = createSoftDeletedEmail(params.userId);
  const email = normalizeDeletionEmail(syntheticEmail);
  const targetEmailHmac = await hmacDeletionEmail(email, hmacKey);
  const proofRef = `${BACKFILL_CODE}:${await hmacResourceRef(
    `${BACKFILL_CODE}:${params.userId}`,
    hmacKey
  )}`;

  return db.transaction(async tx => {
    if (!(await isActiveDeletionAdmin(tx, params.adminUserId))) {
      return { status: 'refused', code: 'active_admin_required' };
    }

    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${deletionAdvisoryLockKey(email).toString()}::int8)`
    );
    const [userRow] = await tx
      .select({
        id: kilocode_users.id,
        google_user_email: kilocode_users.google_user_email,
        blocked_reason: kilocode_users.blocked_reason,
        is_bot: kilocode_users.is_bot,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, params.userId))
      .for('update')
      .limit(1);
    const classified = classifyHistoricalUser(userRow, {
      userId: params.userId,
      syntheticEmail,
    });
    if (!classified.accepted) return classified.result;
    const user = classified.user;

    const [existing] = await tx
      .select({ id: user_deletion_requests.id, status: user_deletion_requests.status })
      .from(user_deletion_requests)
      .where(
        and(
          eq(user_deletion_requests.target_email_hmac, targetEmailHmac),
          eq(user_deletion_requests.cloud_subject_proof_ref, proofRef),
          eq(user_deletion_requests.catalog_version, USER_DELETION_ID_ONLY_CATALOG_VERSION)
        )
      )
      .limit(1);
    if (existing) {
      return { status: 'existing', requestId: existing.id, requestStatus: existing.status };
    }

    const [active] = await tx
      .select({ id: user_deletion_requests.id })
      .from(user_deletion_requests)
      .where(
        and(
          inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES),
          or(
            eq(user_deletion_requests.user_id, user.id),
            eq(user_deletion_requests.target_email_hmac, targetEmailHmac)
          )
        )
      )
      .limit(1);
    if (active) {
      return { status: 'refused', code: 'active_deletion_request', requestId: active.id };
    }

    try {
      await assertNoLiveSubscriptionsForSoftDelete(user.id, tx);
    } catch (error) {
      if (error instanceof SoftDeletePreconditionError) {
        return { status: 'refused', code: 'live_subscription' };
      }
      throw error;
    }
    if (!params.execute) return { status: 'eligible' };

    const [request] = await tx
      .insert(user_deletion_requests)
      .values({
        user_id: user.id,
        status: UserDeletionRequestStatus.InProgress,
        catalog_version: USER_DELETION_ID_ONLY_CATALOG_VERSION,
        requested_by_kilo_user_id: params.adminUserId,
        target_email: syntheticEmail,
        target_email_hmac: targetEmailHmac,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
        cloud_subject_proof_ref: proofRef,
      })
      .returning({ id: user_deletion_requests.id });
    if (!request) throw new Error('Failed to create historical deletion request');

    await tx.insert(user_deletion_steps).values(
      catalogForVersion(USER_DELETION_ID_ONLY_CATALOG_VERSION).map(({ stepKey }) => ({
        request_id: request.id,
        step_key: stepKey,
        status: UserDeletionStepStatus.Pending,
      }))
    );
    await writeDeletionAudit(tx, {
      requestId: request.id,
      eventType: UserDeletionAuditEventType.RequestCreated,
      actorKiloUserId: params.adminUserId,
      targetEmailHmac,
      subjectKey: 'request',
      details: { catalog_version: USER_DELETION_ID_ONLY_CATALOG_VERSION, code: BACKFILL_CODE },
    });
    return { status: 'enqueued', requestId: request.id };
  });
}

const HISTORICAL_FALLBACK_CONCURRENCY = 5;

export async function enqueueHistoricalUserDeletions(params: {
  userIds: string[];
  adminUserId: string;
  execute?: boolean;
}): Promise<HistoricalEnqueueResult[]> {
  if (params.userIds.length === 0) return [];

  // Configuration and secret failures must fail fast rather than fan out into
  // one HMAC lookup per user below.
  const hmacKey = await readDeletionHmacKey();
  const items = await preparePreviewItems(params.userIds, hmacKey);

  try {
    return await db.transaction(async tx => {
      const results = new Array<HistoricalEnqueueResult>(items.length);
      if (!(await isActiveDeletionAdmin(tx, params.adminUserId))) {
        return items.map((): BackfillResult => ({
          status: 'refused',
          code: 'active_admin_required',
        }));
      }

      await acquireAdvisoryLocks(
        tx,
        sortedAdvisoryLockKeys(
          items.map(item => deletionAdvisoryLockKey(normalizeDeletionEmail(item.syntheticEmail)))
        )
      );

      const uniqueUserIds = [...new Set(items.map(item => item.userId))];
      const users = await tx
        .select({
          id: kilocode_users.id,
          google_user_email: kilocode_users.google_user_email,
          blocked_reason: kilocode_users.blocked_reason,
          is_bot: kilocode_users.is_bot,
        })
        .from(kilocode_users)
        .where(inArray(kilocode_users.id, uniqueUserIds))
        .orderBy(asc(kilocode_users.id))
        .for('update');
      const usersById = new Map(users.map(user => [user.id, user]));
      const pendingSubscriptions = await resolveHistoricalCandidates(tx, items, usersById, results);

      const blockers =
        pendingSubscriptions.length > 0
          ? await findLiveSoftDeleteSubscriptions(
              [...new Set(pendingSubscriptions.map(pending => pending.userId))],
              tx
            )
          : null;
      const createdByKey = new Map<string, { id: string; status: UserDeletionRequestStatus }>();
      const createdByUserId = new Map<string, string>();
      const createdByHmac = new Map<string, string>();
      const requestInserts: (typeof user_deletion_requests.$inferInsert)[] = [];
      const stepInserts: (typeof user_deletion_steps.$inferInsert)[] = [];
      const auditWrites: AuditWrite[] = [];
      const catalogSteps = catalogForVersion(USER_DELETION_ID_ONLY_CATALOG_VERSION);

      for (const pending of pendingSubscriptions) {
        const key = `${pending.item.targetEmailHmac}\0${pending.item.proofRef}`;
        const existing = createdByKey.get(key);
        if (existing) {
          results[pending.index] = {
            status: 'existing',
            requestId: existing.id,
            requestStatus: existing.status,
          };
          continue;
        }
        const active =
          createdByUserId.get(pending.userId) ?? createdByHmac.get(pending.item.targetEmailHmac);
        if (active) {
          results[pending.index] = {
            status: 'refused',
            code: 'active_deletion_request',
            requestId: active,
          };
          continue;
        }
        if (blockers?.has(pending.userId)) {
          results[pending.index] = { status: 'refused', code: 'live_subscription' };
          continue;
        }
        if (!params.execute) {
          results[pending.index] = { status: 'eligible' };
          continue;
        }

        const requestId = crypto.randomUUID();
        requestInserts.push({
          id: requestId,
          user_id: pending.userId,
          status: UserDeletionRequestStatus.InProgress,
          catalog_version: USER_DELETION_ID_ONLY_CATALOG_VERSION,
          requested_by_kilo_user_id: params.adminUserId,
          target_email: pending.item.syntheticEmail,
          target_email_hmac: pending.item.targetEmailHmac,
          cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
          cloud_subject_proof_ref: pending.item.proofRef,
        });
        for (const { stepKey } of catalogSteps) {
          stepInserts.push({
            request_id: requestId,
            step_key: stepKey,
            status: UserDeletionStepStatus.Pending,
          });
        }
        auditWrites.push({
          requestId,
          eventType: UserDeletionAuditEventType.RequestCreated,
          actorKiloUserId: params.adminUserId,
          targetEmailHmac: pending.item.targetEmailHmac,
          subjectKey: 'request',
          details: { catalog_version: USER_DELETION_ID_ONLY_CATALOG_VERSION, code: BACKFILL_CODE },
        });
        createdByKey.set(key, { id: requestId, status: UserDeletionRequestStatus.InProgress });
        createdByUserId.set(pending.userId, requestId);
        createdByHmac.set(pending.item.targetEmailHmac, requestId);
        results[pending.index] = { status: 'enqueued', requestId };
      }

      for (const chunk of chunks(requestInserts)) {
        await tx.insert(user_deletion_requests).values(chunk);
      }
      for (const chunk of chunks(stepInserts)) {
        await tx.insert(user_deletion_steps).values(chunk);
      }
      for (const chunk of chunks(auditWrites)) {
        await writeDeletionAudits(tx, chunk);
      }
      return results;
    });
  } catch {
    // Case variants share an advisory lock, so keep them sequential in input
    // order while distinct targets retry with bounded concurrency. Reuse the
    // already loaded HMAC key to avoid a per-user secret read.
    const groups = new Map<string, Array<{ index: number; userId: string }>>();
    items.forEach((item, index) => {
      const group = groups.get(item.targetEmailHmac);
      if (group) {
        group.push({ index, userId: item.userId });
      } else {
        groups.set(item.targetEmailHmac, [{ index, userId: item.userId }]);
      }
    });
    const results = new Array<HistoricalEnqueueResult>(items.length);
    const limit = pLimit(HISTORICAL_FALLBACK_CONCURRENCY);
    await Promise.all(
      [...groups.values()].map(group =>
        limit(async () => {
          for (const { index, userId } of group) {
            try {
              results[index] = await enqueueHistoricalUserDeletionWithKey(
                {
                  userId,
                  adminUserId: params.adminUserId,
                  execute: params.execute,
                },
                hmacKey
              );
            } catch {
              results[index] = { status: 'failed' };
            }
          }
        })
      )
    );
    return results;
  }
}

/**
 * Batched, read-only preview for historical user IDs. Performs no transaction
 * and takes no locks, and uses a fixed number of selects regardless of batch
 * size while matching the per-ID outcomes of `enqueueHistoricalUserDeletion`
 * with `execute: false`.
 */
export async function previewHistoricalUserDeletions(params: {
  userIds: string[];
  adminUserId: string;
}): Promise<BackfillResult[]> {
  if (params.userIds.length === 0) return [];

  const hmacKey = await readDeletionHmacKey();
  const items = await preparePreviewItems(params.userIds, hmacKey);

  if (!(await isActiveDeletionAdmin(db, params.adminUserId))) {
    return items.map((): BackfillResult => ({ status: 'refused', code: 'active_admin_required' }));
  }

  const results: BackfillResult[] = [];
  const uniqueUserIds = [...new Set(items.map(item => item.userId))];
  const users = await db
    .select({
      id: kilocode_users.id,
      google_user_email: kilocode_users.google_user_email,
      blocked_reason: kilocode_users.blocked_reason,
      is_bot: kilocode_users.is_bot,
    })
    .from(kilocode_users)
    .where(inArray(kilocode_users.id, uniqueUserIds));
  const usersById = new Map(users.map(user => [user.id, user]));
  const pendingSubscriptions = await resolveHistoricalCandidates(db, items, usersById, results);

  if (pendingSubscriptions.length > 0) {
    const blockers = await findLiveSoftDeleteSubscriptions(
      [...new Set(pendingSubscriptions.map(pending => pending.userId))],
      db
    );
    for (const pending of pendingSubscriptions) {
      results[pending.index] = blockers.has(pending.userId)
        ? { status: 'refused', code: 'live_subscription' }
        : { status: 'eligible' };
    }
  }

  return results;
}
