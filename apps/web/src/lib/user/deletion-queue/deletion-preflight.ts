import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { kilocode_users, user_deletion_requests, type User } from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
} from '@kilocode/db/schema-types';
import { isSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { assertNoLiveSubscriptionsForSoftDelete, SoftDeletePreconditionError } from '@/lib/user';
import { persistPreflightOutcomeTx } from '@/lib/user/deletion-queue/deletion-outcomes';
import { accountDeletedAuthorityEvent } from './deletion-access';
import {
  assertOpenAiIdentitiesReservable,
  prepareOpenAiIdentityHasher,
} from '../blocked-openai-identities';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
  WebAuthorityHoldUnavailable,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  classifyCloudSubject,
  type CloudSubjectClassification,
} from '@/lib/user/deletion-queue/deletion-enqueue';
import {
  deletionAdvisoryLockKey,
  DeletionHmacCredentialUnavailableError,
  hmacDeletionEmail,
} from '@/lib/user/deletion-queue/deletion-hmac';
import {
  classifyProtectedIdentity,
  isBlockedDeletionTargetEmail,
  normalizeDeletionEmail,
} from '@/lib/user/deletion-queue/deletion-intake';
import { resolveTicketEmail } from '@/lib/user/deletion-queue/deletion-ticket-resolve';
import {
  ACTIVE_REQUEST_STATUSES,
  DUPLICATE_OF_ACTIVE_REQUEST_ATTENTION_CODE,
  type DeletionPreflightOutcome,
} from '@/lib/user/deletion-queue/deletion-types';

type DeletionRequest = typeof user_deletion_requests.$inferSelect;
type KilocodeUser = typeof kilocode_users.$inferSelect;

export type PreflightResult =
  | { kind: 'promoted'; userId: string | null }
  | { kind: 'attention'; code: string }
  | { kind: 'skipped'; reason: 'not_pending' | 'not_found' | 'already_blocked' | 'retryable' };

async function handlePreflightError(requestId: string, error: unknown): Promise<PreflightResult> {
  if (
    !(error instanceof WebAuthorityHoldUnavailable) &&
    !(error instanceof DeletionHmacCredentialUnavailableError)
  ) {
    throw error;
  }
  await db
    .update(user_deletion_requests)
    .set({ last_progress_at: sql`now()` })
    .where(eq(user_deletion_requests.id, requestId));
  return { kind: 'skipped', reason: 'retryable' };
}

export async function runDeletionPreflight(requestId: string): Promise<PreflightResult> {
  const [snapshot] = await db
    .select()
    .from(user_deletion_requests)
    .where(eq(user_deletion_requests.id, requestId));
  if (!snapshot) return { kind: 'skipped', reason: 'not_found' };
  if (snapshot.status !== UserDeletionRequestStatus.Pending) {
    return { kind: 'skipped', reason: 'not_pending' };
  }
  if (snapshot.preflight_attention_code) {
    return { kind: 'skipped', reason: 'already_blocked' };
  }

  let resolvedTicketEmail: string | null = null;
  let resolvedTicketAttentionCode: string | null = null;
  if (!snapshot.target_email && snapshot.pylon_ticket_ref) {
    const resolved = await resolveTicketEmail(snapshot.pylon_ticket_ref);
    if (resolved.kind === 'retryable') {
      await db
        .update(user_deletion_requests)
        .set({ last_progress_at: sql`now()` })
        .where(eq(user_deletion_requests.id, requestId));
      return { kind: 'skipped', reason: 'retryable' };
    }
    if (resolved.kind === 'attention') {
      resolvedTicketAttentionCode = resolved.code;
    } else {
      resolvedTicketEmail = resolved.email;
    }
  }

  const hashOpenAiIdentity = resolvedTicketAttentionCode
    ? null
    : await prepareOpenAiIdentityHasher();
  let accessDisabledUserId: string | undefined;
  let postCommitInvalidation: (() => void) | undefined;
  let result: PreflightResult | { kind: 'hold'; subject: string };
  try {
    result = await withWebAuthorityWriter<PreflightResult | { kind: 'hold'; subject: string }>(
      async tx => {
        const [request] = await tx
          .select()
          .from(user_deletion_requests)
          .where(eq(user_deletion_requests.id, requestId))
          .for('update');
        if (!request) return { kind: 'skipped', reason: 'not_found' };
        if (request.status !== UserDeletionRequestStatus.Pending) {
          return { kind: 'skipped', reason: 'not_pending' };
        }
        if (request.preflight_attention_code) {
          return { kind: 'skipped', reason: 'already_blocked' };
        }

        let effectiveRequest = request;
        let outcome: DeletionPreflightOutcome;
        if (resolvedTicketAttentionCode) {
          outcome = { kind: 'needs_attention', errorCode: resolvedTicketAttentionCode };
        } else {
          const evaluated = await evaluateDeletionPreflight(tx, request, resolvedTicketEmail);
          effectiveRequest = evaluated.request;
          outcome = evaluated.outcome;
        }

        if (
          outcome.kind === 'promoted' &&
          outcome.adoptedUserId &&
          webAuthorityEnabled() &&
          (await requiresWebAuthorityHold(outcome.adoptedUserId, tx))
        ) {
          return { kind: 'hold', subject: outcome.adoptedUserId } as const;
        }
        const persisted = await persistPreflightOutcomeTx(tx, effectiveRequest, outcome, {
          hashOpenAiIdentity,
        });
        if (persisted.kind === 'applied') {
          accessDisabledUserId = persisted.accessDisabledUserId;
          postCommitInvalidation = persisted.postCommitInvalidation;
        }
        return toPreflightResult(persisted.kind === 'skipped' ? persisted : outcome);
      }
    );
  } catch (error) {
    return handlePreflightError(requestId, error);
  }
  if (result.kind !== 'hold') {
    postCommitInvalidation?.();
    if (accessDisabledUserId)
      await scheduleDeviceSessionRealtimeClose({ kiloUserId: accessDisabledUserId });
    return result;
  }

  const { subject } = result;
  const nowIso = new Date().toISOString();
  const load = async (tx: DrizzleTransaction) => {
    const [locked] = await tx
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId))
      .for('update');
    if (!locked) return null;
    const { request, outcome } = await evaluateDeletionPreflight(tx, locked);
    if (outcome.kind !== 'promoted' || outcome.adoptedUserId !== subject) return null;
    return {
      request,
      outcome,
      effects: [accountDeletedAuthorityEvent(request.requested_by_kilo_user_id)],
    };
  };
  try {
    await assertOpenAiIdentitiesReservable(subject, hashOpenAiIdentity);
    const heldResult =
      (await runHeldWebAuthorityMutation({
        subject,
        async plan(tx) {
          const current = await load(tx);
          if (!current) return null;
          return {
            mutation: [
              'deletion-preflight',
              requestId,
              subject,
              current.request.target_email_hmac,
              nowIso,
            ],
            effects: current.effects,
          };
        },
        async apply(tx) {
          const current = await load(tx);
          if (!current) throw new WebAuthorityHoldUnavailable();
          const persisted = await persistPreflightOutcomeTx(tx, current.request, current.outcome, {
            preparedAccess: { subject, nowIso },
            hashOpenAiIdentity,
          });
          if (persisted.kind === 'applied') {
            accessDisabledUserId = persisted.accessDisabledUserId;
            postCommitInvalidation = persisted.postCommitInvalidation;
          }
          return { value: toPreflightResult(current.outcome), effects: current.effects };
        },
      })) ?? ({ kind: 'skipped', reason: 'retryable' } as const);
    postCommitInvalidation?.();
    if (accessDisabledUserId)
      await scheduleDeviceSessionRealtimeClose({ kiloUserId: accessDisabledUserId });
    return heldResult;
  } catch (error) {
    return handlePreflightError(requestId, error);
  }
}

type ResolvedTicketEmailApplication =
  | {
      kind: 'applied';
      email: string;
      hmac: string;
      subject: CloudSubjectClassification;
      currentUser: KilocodeUser | null;
    }
  | DeletionPreflightOutcome;

async function applyResolvedTicketEmail(
  tx: DrizzleTransaction,
  request: DeletionRequest,
  email: string
): Promise<ResolvedTicketEmailApplication> {
  if (isBlockedDeletionTargetEmail(email)) {
    return { kind: 'needs_attention', errorCode: 'relay_or_internal_email' };
  }

  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${deletionAdvisoryLockKey(email).toString()}::int8)`
  );

  const hmac = await hmacDeletionEmail(email);
  const [collision] = await tx
    .select({ id: user_deletion_requests.id })
    .from(user_deletion_requests)
    .where(
      and(
        eq(user_deletion_requests.target_email_hmac, hmac),
        inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES)
      )
    )
    .limit(1);
  if (collision && collision.id !== request.id) {
    return {
      kind: 'needs_attention',
      errorCode: DUPLICATE_OF_ACTIVE_REQUEST_ATTENTION_CODE,
    };
  }

  const currentUsers = (
    await tx
      .select()
      .from(kilocode_users)
      .where(eq(sql`lower(${kilocode_users.google_user_email})`, email))
  ).filter(user => !isSoftDeletedBlockedReason(user.blocked_reason));
  if (currentUsers.length > 1) {
    return { kind: 'needs_attention', errorCode: 'ambiguous_cloud_identity' };
  }

  const currentUser = currentUsers[0] ?? null;
  const subject = await classifyCloudSubject(tx, { email, currentUser });
  await tx
    .update(user_deletion_requests)
    .set({
      target_email: email,
      target_email_hmac: hmac,
      user_id: subject.userId,
      cloud_subject_resolution: subject.resolution,
      cloud_subject_proof_ref: subject.proofRef,
    })
    .where(eq(user_deletion_requests.id, request.id));
  return { kind: 'applied', email, hmac, subject, currentUser };
}

async function evaluateDeletionPreflight(
  tx: DrizzleTransaction,
  request: DeletionRequest,
  resolvedTicketEmail?: string | null
): Promise<{ request: DeletionRequest; outcome: DeletionPreflightOutcome }> {
  if (request.status !== UserDeletionRequestStatus.Pending) {
    return { request, outcome: { kind: 'skipped', reason: 'not_pending' } };
  }
  if (request.preflight_attention_code) {
    return { request, outcome: { kind: 'skipped', reason: 'already_blocked' } };
  }

  let effectiveRequest = request;
  let identity: { email: string; currentUser: KilocodeUser | null } | null = null;
  if (resolvedTicketEmail && !request.target_email) {
    const applied = await applyResolvedTicketEmail(tx, request, resolvedTicketEmail);
    if (applied.kind !== 'applied') {
      return { request, outcome: applied };
    }
    effectiveRequest = {
      ...request,
      target_email: applied.email,
      target_email_hmac: applied.hmac,
      user_id: applied.subject.userId,
      cloud_subject_resolution: applied.subject.resolution,
      cloud_subject_proof_ref: applied.subject.proofRef,
    };
    identity = { email: applied.email, currentUser: applied.currentUser };
  }

  const targetEmail = effectiveRequest.target_email;
  if (!targetEmail) {
    return {
      request: effectiveRequest,
      outcome: { kind: 'needs_attention', errorCode: 'missing_target_email' },
    };
  }

  if (!identity) {
    if (isBlockedDeletionTargetEmail(targetEmail)) {
      return {
        request: effectiveRequest,
        outcome: { kind: 'needs_attention', errorCode: 'relay_or_internal_email' },
      };
    }

    const email = normalizeDeletionEmail(targetEmail);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${deletionAdvisoryLockKey(email).toString()}::int8)`
    );
    const currentUsers = (
      await tx
        .select()
        .from(kilocode_users)
        .where(eq(sql`lower(${kilocode_users.google_user_email})`, email))
    ).filter(user => !isSoftDeletedBlockedReason(user.blocked_reason));
    if (currentUsers.length > 1) {
      return {
        request: effectiveRequest,
        outcome: { kind: 'needs_attention', errorCode: 'ambiguous_cloud_identity' },
      };
    }
    identity = { email, currentUser: currentUsers[0] ?? null };
  }

  const { email, currentUser } = identity;
  if (
    !effectiveRequest.user_id &&
    effectiveRequest.cloud_subject_resolution ===
      UserDeletionCloudSubjectResolution.AuthoritativeAbsence &&
    currentUser
  ) {
    return {
      request: effectiveRequest,
      outcome: { kind: 'needs_attention', errorCode: 'user_identity_mismatch' },
    };
  }
  if (effectiveRequest.user_id) {
    if (!currentUser || currentUser.id !== effectiveRequest.user_id) {
      return {
        request: effectiveRequest,
        outcome: { kind: 'needs_attention', errorCode: 'user_identity_mismatch' },
      };
    }
    if (normalizeDeletionEmail(currentUser.google_user_email) !== email) {
      return {
        request: effectiveRequest,
        outcome: { kind: 'needs_attention', errorCode: 'user_identity_mismatch' },
      };
    }
  }

  const adoptedUser = currentUser;
  const refusal = classifyProtectedIdentity({
    email,
    user: adoptedUser,
    actor: {
      id: effectiveRequest.requested_by_kilo_user_id,
      email: effectiveRequest.requested_by_email,
    },
    allowSelf: Boolean(
      !effectiveRequest.pylon_ticket_ref &&
      adoptedUser &&
      effectiveRequest.requested_by_kilo_user_id === adoptedUser.id
    ),
  });
  if (refusal) {
    return { request: effectiveRequest, outcome: { kind: 'needs_attention', errorCode: refusal } };
  }

  if (adoptedUser) {
    try {
      await assertNoLiveSubscriptionsForSoftDelete(adoptedUser.id, tx);
    } catch (error) {
      if (error instanceof SoftDeletePreconditionError) {
        const code =
          error.subscriptionKind === 'kilo_pass'
            ? 'kilo_pass_active'
            : error.subscriptionKind === 'kiloclaw'
              ? 'kiloclaw_subscription_active'
              : null;
        if (code) {
          return {
            request: effectiveRequest,
            outcome: { kind: 'needs_attention', errorCode: code },
          };
        }
      }
      throw error;
    }
  }

  return {
    request: effectiveRequest,
    outcome: { kind: 'promoted', adoptedUserId: adoptedUser?.id ?? null },
  };
}

function toPreflightResult(
  outcome:
    | DeletionPreflightOutcome
    | { kind: 'skipped'; reason: 'not_found' | 'not_pending' | 'already_blocked' }
): PreflightResult {
  if (outcome.kind === 'promoted') {
    return { kind: 'promoted', userId: outcome.adoptedUserId };
  }
  if (outcome.kind === 'needs_attention') {
    return { kind: 'attention', code: outcome.errorCode };
  }
  return { kind: 'skipped', reason: outcome.reason };
}

export type { User };
