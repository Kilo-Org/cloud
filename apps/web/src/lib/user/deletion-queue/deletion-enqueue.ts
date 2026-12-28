import { and, eq, inArray, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
import {
  deleted_user_email_tombstones,
  kilocode_users,
  user_deletion_requests,
  user_deletion_steps,
  type User,
} from '@kilocode/db/schema';
import {
  UserDeletionAuditEventType,
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
} from '@kilocode/db/schema-types';
import { isSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete';
import { hashNormalizedEmailForDeletionTombstone } from '@/lib/impact/referral';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { lowerEmailVariants, normalizeEmailVariants } from '@kilocode/web-shared/lib/email-address';
import { catalogForVersion } from '@/lib/user/deletion-queue/deletion-catalog';
import { USER_DELETION_CATALOG_VERSION } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { writeDeletionAudit } from '@/lib/user/deletion-queue/deletion-audit';
import {
  deletionAdvisoryLockKey,
  deletionRequestAuditHmac,
  deletionTicketAdvisoryLockKey,
  hmacDeletionEmail,
} from '@/lib/user/deletion-queue/deletion-hmac';
import {
  classifyDeletionEnqueueTarget,
  classifyProtectedIdentity,
  DeletionRefusalCode,
  normalizeDeletionEmail,
  type DeletionRefusalCode as RefusalCode,
} from '@/lib/user/deletion-queue/deletion-intake';
import { ACTIVE_REQUEST_STATUSES } from '@/lib/user/deletion-queue/deletion-types';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  enqueueUserAuthority,
  holdsWebAuthority,
  userAuthorityActor,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

export type EnqueueActor = {
  kiloUserId: string | null;
  email?: string | null;
};

export type EnqueueTarget = {
  email?: string;
  pylonTicket?: string;
  trustedUserId?: string;
  allowSelf?: boolean;
};

export type EnqueueResult =
  | { status: 'enqueued'; requestId: string; userId: string | null }
  | { status: 'already_active'; requestId: string }
  | { status: 'refused'; code: RefusalCode }
  | { status: 'invalid'; code: RefusalCode };

export type CloudSubjectClassification = {
  resolution: UserDeletionCloudSubjectResolution;
  userId: string | null;
  proofRef: string | null;
};

const BULK_ENQUEUE_CONCURRENCY = 5;

type PreparedEnqueueTarget =
  | {
      index: number;
      target: EnqueueTarget;
      kind: 'email';
      canonicalKey: string;
      email: string;
      ticket: string | null;
      pastedEmail: string;
    }
  | {
      index: number;
      target: EnqueueTarget;
      kind: 'ticket';
      canonicalKey: string;
      ticket: string;
    };

export async function enqueueUserDeletionTargets(params: {
  actor: EnqueueActor;
  targets: EnqueueTarget[];
  catalogVersion?: number;
}): Promise<EnqueueResult[]> {
  const catalogVersion = resolvedCatalogVersion(params.catalogVersion);
  const results = new Array<EnqueueResult>(params.targets.length);
  const preparedTargets: PreparedEnqueueTarget[] = [];

  params.targets.forEach((target, index) => {
    const classified = classifyDeletionEnqueueTarget(target);
    if (classified.kind === 'invalid' || classified.kind === 'refused') {
      results[index] = { status: classified.kind, code: classified.code };
      return;
    }
    preparedTargets.push(
      classified.kind === 'ticket'
        ? {
            index,
            target,
            kind: 'ticket',
            canonicalKey: classified.canonicalKey,
            ticket: classified.ticket,
          }
        : {
            index,
            target,
            kind: 'email',
            canonicalKey: classified.canonicalKey,
            email: classified.email,
            ticket: classified.ticket,
            pastedEmail: classified.pastedEmail,
          }
    );
  });

  const groups = groupPreparedTargetsBySharedKey(preparedTargets);

  let failed = false;
  let firstError: unknown;
  const limit = pLimit(BULK_ENQUEUE_CONCURRENCY);
  await Promise.all(
    [...groups.values()].map(group =>
      limit(async () => {
        if (failed) return;
        try {
          const activeRequestIds = new Map<string, string>();
          for (const item of group) {
            if (failed) return;
            const activeRequestId = activeRequestIds.get(item.canonicalKey);
            if (activeRequestId) {
              results[item.index] = { status: 'already_active', requestId: activeRequestId };
              continue;
            }
            if (item.kind === 'ticket') {
              const result = await enqueueTicketOnlyTarget({
                actor: params.actor,
                ticket: item.ticket,
                catalogVersion,
              });
              results[item.index] = result;
              if (result.status === 'enqueued' || result.status === 'already_active') {
                activeRequestIds.set(item.canonicalKey, result.requestId);
              }
              continue;
            }
            const outcome = await enqueueEmailTarget({
              actor: params.actor,
              target: item.target,
              email: item.email,
              ticket: item.ticket,
              pastedEmail: item.pastedEmail,
              catalogVersion,
            });
            results[item.index] = outcome.result;
            if (outcome.matchesCanonicalTarget) {
              activeRequestIds.set(item.canonicalKey, outcome.result.requestId);
            }
          }
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
        }
      })
    )
  );
  if (failed) throw firstError;
  return results;
}

function groupPreparedTargetsBySharedKey(
  items: PreparedEnqueueTarget[]
): Map<number, PreparedEnqueueTarget[]> {
  const parent = items.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (true) {
      const next = parent[root];
      if (next === undefined || next === root) break;
      root = next;
    }
    let current = index;
    while (true) {
      const next = parent[current];
      if (next === undefined || next === current) break;
      parent[current] = root;
      current = next;
    }
    return root;
  };
  const union = (left: number, right: number) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
  };

  const firstIndexByKey = new Map<string, number>();
  items.forEach((item, index) => {
    const keys = [item.canonicalKey];
    if (item.kind === 'email' && item.ticket) {
      keys.push(`ticket:${item.ticket.replace(/^#/, '')}`);
    }
    for (const key of keys) {
      const firstIndex = firstIndexByKey.get(key);
      if (firstIndex === undefined) {
        firstIndexByKey.set(key, index);
      } else {
        union(firstIndex, index);
      }
    }
  });

  const groups = new Map<number, PreparedEnqueueTarget[]>();
  items.forEach((item, index) => {
    const root = find(index);
    const group = groups.get(root);
    if (group) {
      group.push(item);
    } else {
      groups.set(root, [item]);
    }
  });
  return groups;
}

type EmailTargetEnqueueOutcome =
  | {
      result:
        | { status: 'enqueued'; requestId: string; userId: string | null }
        | { status: 'already_active'; requestId: string };
      matchesCanonicalTarget: true;
    }
  | { result: EnqueueResult; matchesCanonicalTarget: false };

function enqueuedOutcome(requestId: string, userId: string | null): EmailTargetEnqueueOutcome {
  return { result: { status: 'enqueued', requestId, userId }, matchesCanonicalTarget: true };
}

function canonicalActiveOutcome(requestId: string): EmailTargetEnqueueOutcome {
  return { result: { status: 'already_active', requestId }, matchesCanonicalTarget: true };
}

function nonCanonicalOutcome(result: EnqueueResult): EmailTargetEnqueueOutcome {
  return { result, matchesCanonicalTarget: false };
}

async function enqueueEmailTarget(params: {
  actor: EnqueueActor;
  target: EnqueueTarget;
  email: string;
  ticket: string | null;
  pastedEmail: string;
  catalogVersion: number;
}): Promise<EmailTargetEnqueueOutcome> {
  const { email, ticket, pastedEmail } = params;
  try {
    return await db.transaction(async tx => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${deletionAdvisoryLockKey(email).toString()}::int8)`
      );

      const writeHmac = await hmacDeletionEmail(email);
      const active = await findActiveRequest(tx, email);
      if (active) {
        return canonicalActiveOutcome(active.id);
      }
      if (ticket) {
        const byTicket = await findActiveRequestByPylonTicket(tx, ticket);
        if (byTicket) {
          return nonCanonicalOutcome({ status: 'already_active', requestId: byTicket.id });
        }
      }

      const currentUsers = await loadCurrentUsersByEmail(tx, email);
      if (currentUsers.length > 1) {
        await writeRefusalAudit(tx, params, writeHmac, DeletionRefusalCode.AmbiguousCloudIdentity);
        return nonCanonicalOutcome({
          status: 'refused',
          code: DeletionRefusalCode.AmbiguousCloudIdentity,
        });
      }

      const currentUser = currentUsers[0] ?? null;
      if (params.target.trustedUserId) {
        if (!currentUser || currentUser.id !== params.target.trustedUserId) {
          return nonCanonicalOutcome({
            status: 'invalid',
            code: DeletionRefusalCode.UserHintMismatch,
          });
        }
        if (normalizeDeletionEmail(currentUser.google_user_email) !== email) {
          return nonCanonicalOutcome({
            status: 'invalid',
            code: DeletionRefusalCode.UserHintMismatch,
          });
        }
      }

      const refusal = classifyProtectedIdentity({
        email,
        user: currentUser,
        actor: { id: params.actor.kiloUserId, email: params.actor.email ?? null },
        allowSelf: params.target.allowSelf,
      });
      if (refusal) {
        await writeRefusalAudit(tx, params, writeHmac, refusal);
        return nonCanonicalOutcome({ status: 'refused', code: refusal });
      }

      if (currentUser) {
        const byUser = await findActiveRequestByUserId(tx, currentUser.id);
        if (byUser) {
          return canonicalActiveOutcome(byUser.id);
        }
      }

      const subject = await classifyCloudSubject(tx, {
        email,
        currentUser,
      });

      const [request] = await tx
        .insert(user_deletion_requests)
        .values({
          user_id: subject.userId,
          status: UserDeletionRequestStatus.Pending,
          catalog_version: params.catalogVersion,
          requested_by_kilo_user_id: params.actor.kiloUserId,
          requested_by_email: requestedByEmail(params.actor),
          target_email: currentUser ? currentUser.google_user_email : pastedEmail,
          target_email_hmac: writeHmac,
          pylon_ticket_ref: ticket,
          cloud_subject_resolution: subject.resolution,
          cloud_subject_proof_ref: subject.proofRef,
        })
        .returning({ id: user_deletion_requests.id });

      if (!request) {
        throw new Error('Failed to insert user deletion request');
      }

      await insertCatalogSteps(tx, request.id, params.catalogVersion);
      await writeDeletionAudit(tx, {
        requestId: request.id,
        eventType: UserDeletionAuditEventType.RequestCreated,
        actorKiloUserId: params.actor.kiloUserId,
        targetEmailHmac: writeHmac,
        subjectKey: 'request',
        details: { catalog_version: params.catalogVersion },
      });

      return enqueuedOutcome(request.id, subject.userId);
    });
  } catch (error) {
    if (isUniqueActiveTargetError(error)) {
      const existing = await db.transaction(async tx => {
        const byEmail = await findActiveRequest(tx, email);
        if (byEmail) return { requestId: byEmail.id, matchesCanonicalTarget: true };
        if (ticket) {
          const byTicket = await findActiveRequestByPylonTicket(tx, ticket);
          if (byTicket) return { requestId: byTicket.id, matchesCanonicalTarget: false };
        }
        const users = await loadCurrentUsersByEmail(tx, email);
        if (users.length !== 1 || !users[0]) return null;
        const byUser = await findActiveRequestByUserId(tx, users[0].id);
        if (!byUser) return null;
        return { requestId: byUser.id, matchesCanonicalTarget: true };
      });
      if (existing) {
        return existing.matchesCanonicalTarget
          ? canonicalActiveOutcome(existing.requestId)
          : nonCanonicalOutcome({ status: 'already_active', requestId: existing.requestId });
      }
    }
    throw error;
  }
}

async function enqueueTicketOnlyTarget(params: {
  actor: EnqueueActor;
  ticket: string;
  catalogVersion: number;
}): Promise<EnqueueResult> {
  try {
    return await db.transaction(async tx => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${deletionTicketAdvisoryLockKey(params.ticket).toString()}::int8)`
      );

      const byTicket = await findActiveRequestByPylonTicket(tx, params.ticket);
      if (byTicket) {
        return { status: 'already_active' as const, requestId: byTicket.id };
      }

      const [request] = await tx
        .insert(user_deletion_requests)
        .values({
          user_id: null,
          status: UserDeletionRequestStatus.Pending,
          catalog_version: params.catalogVersion,
          requested_by_kilo_user_id: params.actor.kiloUserId,
          requested_by_email: requestedByEmail(params.actor),
          target_email: null,
          target_email_hmac: null,
          pylon_ticket_ref: params.ticket,
          cloud_subject_resolution: UserDeletionCloudSubjectResolution.Unresolved,
          cloud_subject_proof_ref: null,
        })
        .returning({ id: user_deletion_requests.id });

      if (!request) {
        throw new Error('Failed to insert user deletion request');
      }

      await insertCatalogSteps(tx, request.id, params.catalogVersion);
      await writeDeletionAudit(tx, {
        requestId: request.id,
        eventType: UserDeletionAuditEventType.RequestCreated,
        actorKiloUserId: params.actor.kiloUserId,
        targetEmailHmac: await deletionRequestAuditHmac({ pylonTicketRef: params.ticket }),
        subjectKey: 'request',
        details: { catalog_version: params.catalogVersion },
      });

      return { status: 'enqueued' as const, requestId: request.id, userId: null };
    });
  } catch (error) {
    if (isUniqueActiveTargetError(error)) {
      const existing = await db.transaction(async tx =>
        findActiveRequestByPylonTicket(tx, params.ticket)
      );
      if (existing) {
        return { status: 'already_active', requestId: existing.id };
      }
    }
    throw error;
  }
}

function requestedByEmail(actor: EnqueueActor): string | null {
  const email = actor.email?.trim() ?? '';
  return email || null;
}

function resolvedCatalogVersion(version: number | undefined): number {
  const resolved = version ?? USER_DELETION_CATALOG_VERSION;
  catalogForVersion(resolved);
  return resolved;
}

async function insertCatalogSteps(
  tx: DrizzleTransaction,
  requestId: string,
  catalogVersion: number
): Promise<void> {
  await tx.insert(user_deletion_steps).values(
    catalogForVersion(catalogVersion).map(entry => ({
      request_id: requestId,
      step_key: entry.stepKey,
    }))
  );
}

export async function cancelPendingDeletionRequest(params: {
  requestId: string;
  actorKiloUserId: string;
}): Promise<{ cancelled: true } | { cancelled: false; code: 'not_pending' | 'not_found' }> {
  const authority = webAuthorityEnabled();
  const cancel = async (tx: DrizzleTransaction) => {
    const [request] = await tx
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, params.requestId))
      .for('update');

    if (!request) {
      return { cancelled: false as const, code: 'not_found' as const };
    }
    if (request.status !== UserDeletionRequestStatus.Pending) {
      return { cancelled: false as const, code: 'not_pending' as const };
    }
    if (request.target_email) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${deletionAdvisoryLockKey(normalizeDeletionEmail(request.target_email)).toString()}::int8)`
      );
    }

    await writeDeletionAudit(tx, {
      requestId: request.id,
      eventType: UserDeletionAuditEventType.Cancelled,
      actorKiloUserId: params.actorKiloUserId,
      targetEmailHmac: await deletionRequestAuditHmac({
        targetEmailHmac: request.target_email_hmac,
        pylonTicketRef: request.pylon_ticket_ref,
      }),
      subjectKey: 'request',
    });

    await scrubControlPlanePii(tx, request.id, UserDeletionRequestStatus.Cancelled);
    // A sign-in that raced this request may have blocked the account's UTS copy. A cancelled
    // deletion lifts that block, unless Web itself still blocks the account. Repeating it is safe.
    if (authority && request.user_id) {
      const [user] = await tx
        .select({
          blocked_at: kilocode_users.blocked_at,
          blocked_reason: kilocode_users.blocked_reason,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, request.user_id))
        .for('update');
      if (user && !isBlockedAccount(user) && !(await holdsWebAuthority(tx, request.user_id))) {
        await enqueueUserAuthority(tx, request.user_id, {
          kind: 'unblock',
          body: {
            actor: userAuthorityActor(params.actorKiloUserId, 'account-deletion'),
            reason: 'access_unblock',
          },
        });
      }
    }
    return { cancelled: true as const };
  };
  return authority ? withWebAuthorityWriter(cancel) : db.transaction(cancel);
}

export async function scrubControlPlanePii(
  tx: DrizzleTransaction,
  requestId: string,
  terminalStatus:
    | typeof UserDeletionRequestStatus.Completed
    | typeof UserDeletionRequestStatus.Cancelled
): Promise<void> {
  const now = sql`now()`;
  await tx
    .update(user_deletion_requests)
    .set({
      status: terminalStatus,
      target_email: null,
      requested_by_email: null,
      pylon_ticket_ref: null,
      user_id: null,
      completed_at: terminalStatus === UserDeletionRequestStatus.Completed ? now : null,
      cancelled_at: terminalStatus === UserDeletionRequestStatus.Cancelled ? now : null,
    })
    .where(eq(user_deletion_requests.id, requestId));

  await tx.execute(sql`
    UPDATE user_deletion_steps
    SET last_error_code = NULL,
      progress_json = '{}'::jsonb,
      manual_evidence_json = CASE
        WHEN manual_evidence_json IS NULL THEN NULL
        ELSE jsonb_build_object(
          'reason', '',
          'evidence', '',
          'actor_kilo_user_id', COALESCE(manual_evidence_json->>'actor_kilo_user_id', ''),
          'recorded_at', COALESCE(manual_evidence_json->>'recorded_at', '')
        )
      END
    WHERE request_id = ${requestId}
  `);

  await tx.execute(sql`
    UPDATE user_deletion_activity
    SET details_json = '{}'::jsonb
    WHERE request_id = ${requestId}
  `);
}

async function writeRefusalAudit(
  tx: DrizzleTransaction,
  params: { actor: EnqueueActor },
  hmac: string,
  code: RefusalCode
): Promise<void> {
  await writeDeletionAudit(tx, {
    requestId: null,
    eventType: UserDeletionAuditEventType.IntakeRefused,
    actorKiloUserId: params.actor.kiloUserId,
    targetEmailHmac: hmac,
    subjectKey: code,
    details: { code },
  });
}

async function findActiveRequest(tx: DrizzleTransaction, email: string) {
  const hmac = await hmacDeletionEmail(email);
  const [row] = await tx
    .select({ id: user_deletion_requests.id })
    .from(user_deletion_requests)
    .where(
      and(
        eq(user_deletion_requests.target_email_hmac, hmac),
        inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES)
      )
    )
    .limit(1);
  return row ?? null;
}

async function findActiveRequestByPylonTicket(tx: DrizzleTransaction, ticket: string) {
  const normalized = ticket.replace(/^#/, '');
  const [row] = await tx
    .select({ id: user_deletion_requests.id })
    .from(user_deletion_requests)
    .where(
      and(
        eq(sql`regexp_replace(${user_deletion_requests.pylon_ticket_ref}, '^#', '')`, normalized),
        inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES)
      )
    )
    .limit(1);
  return row ?? null;
}

async function findActiveRequestByUserId(tx: DrizzleTransaction, userId: string) {
  const [row] = await tx
    .select({ id: user_deletion_requests.id })
    .from(user_deletion_requests)
    .where(
      and(
        eq(user_deletion_requests.user_id, userId),
        inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES)
      )
    )
    .limit(1);
  return row ?? null;
}

async function loadCurrentUsersByEmail(tx: DrizzleTransaction, email: string): Promise<User[]> {
  const users = await tx
    .select()
    .from(kilocode_users)
    .where(inArray(sql`lower(${kilocode_users.google_user_email})`, lowerEmailVariants(email)));
  return users.filter(user => !isSoftDeletedBlockedReason(user.blocked_reason));
}

export async function classifyCloudSubject(
  tx: DrizzleTransaction,
  params: {
    email: string;
    currentUser: User | null;
  }
): Promise<CloudSubjectClassification> {
  if (params.currentUser) {
    return {
      resolution: UserDeletionCloudSubjectResolution.CurrentUser,
      userId: params.currentUser.id,
      proofRef: null,
    };
  }

  const tombstoneHashes = [
    ...new Set([
      hashNormalizedEmailForDeletionTombstone(params.email),
      ...normalizeEmailVariants(params.email).map(hashNormalizedEmailForDeletionTombstone),
    ]),
  ];
  const [tombstone] = await tx
    .select({ hash: deleted_user_email_tombstones.normalized_email_hash })
    .from(deleted_user_email_tombstones)
    .where(inArray(deleted_user_email_tombstones.normalized_email_hash, tombstoneHashes))
    .limit(1);

  const hmac = await hmacDeletionEmail(params.email);
  const [completed] = await tx
    .select({ id: user_deletion_requests.id })
    .from(user_deletion_requests)
    .where(
      and(
        eq(user_deletion_requests.target_email_hmac, hmac),
        eq(user_deletion_requests.status, UserDeletionRequestStatus.Completed)
      )
    )
    .orderBy(user_deletion_requests.completed_at)
    .limit(1);

  if (completed) {
    return {
      resolution: UserDeletionCloudSubjectResolution.PriorQueueCleanup,
      userId: null,
      proofRef: completed.id,
    };
  }
  if (tombstone) {
    return {
      resolution: UserDeletionCloudSubjectResolution.LegacyIdentityUnresolved,
      userId: null,
      proofRef: 'deleted_user_email_tombstone',
    };
  }
  return {
    resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
    userId: null,
    proofRef: null,
  };
}

function isUniqueActiveTargetError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const cause = 'cause' in error ? error.cause : error;
  if (!cause || typeof cause !== 'object') return false;
  const constraint = 'constraint' in cause ? cause.constraint : undefined;
  return (
    constraint === 'UQ_user_deletion_requests_active_email_hmac' ||
    constraint === 'UQ_user_deletion_requests_active_user_id' ||
    constraint === 'UQ_user_deletion_requests_active_pylon_ticket'
  );
}

export { UserDeletionStepKey };
