import '@/tests/setup/mock-device-session-realtime';
import { and, eq } from 'drizzle-orm';
import {
  kilocode_users,
  user_deletion_activity,
  user_deletion_audit_events,
  user_deletion_requests,
  user_deletion_steps,
} from '@kilocode/db/schema';
import {
  UserDeletionAuditEventType,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import {
  bulkRetryAttentionTasks,
  markTaskManuallyVerified,
  persistHandlerOutcome,
  persistRejectedPreflight,
  retryAttentionTask,
  retryBlockedPreflight,
} from '@/lib/user/deletion-queue/deletion-outcomes';
import { runDeletionPreflight } from '@/lib/user/deletion-queue/deletion-preflight';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

describe('persistHandlerOutcome progress', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('writes retry progress onto the step', async () => {
    const { requestId, claimToken } = await enqueueRunningStep(UserDeletionStepKey.CliV2Sessions);

    const result = await persistHandlerOutcome({
      requestId,
      stepKey: UserDeletionStepKey.CliV2Sessions,
      claimToken,
      outcome: {
        kind: 'retry',
        errorCode: 'http_500',
        httpStatusClass: '5xx',
        progress: { processed_count: 10 },
      },
    });

    expect(result.kind).toBe('applied');
    const step = await loadStep(requestId, UserDeletionStepKey.CliV2Sessions);
    expect(step?.status).toBe(UserDeletionStepStatus.RetryWait);
    expect(step?.progress_json).toEqual({ processed_count: 10 });
  });

  it('writes needs_attention progress onto the step', async () => {
    const { requestId, claimToken } = await enqueueRunningStep(UserDeletionStepKey.CliV2Sessions);

    const result = await persistHandlerOutcome({
      requestId,
      stepKey: UserDeletionStepKey.CliV2Sessions,
      claimToken,
      outcome: {
        kind: 'needs_attention',
        errorCode: 'session_identity_mismatch',
        progress: { processed_count: 7 },
      },
    });

    expect(result.kind).toBe('applied');
    const step = await loadStep(requestId, UserDeletionStepKey.CliV2Sessions);
    expect(step?.status).toBe(UserDeletionStepStatus.NeedsAttention);
    expect(step?.progress_json).toEqual({ processed_count: 7 });
  });
});

describe('markTaskManuallyVerified', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('marks a stuck Customer.io step as manually verified', async () => {
    const { admin, requestId } = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Customerio,
      status: UserDeletionStepStatus.NeedsAttention,
    });

    const verified = await markTaskManuallyVerified({
      requestId,
      stepKey: UserDeletionStepKey.Customerio,
      actorKiloUserId: admin.id,
      reason: 'Confirmed in Customer.io UI',
      evidence: 'Customer.io deletion task 12345 succeeded',
    });

    expect(verified).toBe(true);
    const step = await loadStep(requestId, UserDeletionStepKey.Customerio);
    expect(step?.status).toBe(UserDeletionStepStatus.ManuallyVerified);
    expect(step?.manual_evidence_json).toMatchObject({
      reason: 'Confirmed in Customer.io UI',
      evidence: 'Customer.io deletion task 12345 succeeded',
      actor_kilo_user_id: admin.id,
    });
    const audits = await db
      .select()
      .from(user_deletion_audit_events)
      .where(
        and(
          eq(user_deletion_audit_events.request_id, requestId),
          eq(user_deletion_audit_events.event_type, UserDeletionAuditEventType.ManualAction),
          eq(user_deletion_audit_events.subject_key, 'customerio:manually_verified')
        )
      );
    expect(audits).toHaveLength(1);
  });

  it('marks a Kiloclaw manual_action_required step as manually verified', async () => {
    const { admin, requestId } = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.KiloclawDestroy,
      status: UserDeletionStepStatus.ManualActionRequired,
    });

    const verified = await markTaskManuallyVerified({
      requestId,
      stepKey: UserDeletionStepKey.KiloclawDestroy,
      actorKiloUserId: admin.id,
      reason: 'Sandbox destroyed manually',
      evidence: 'Sandbox list no longer contains the target',
    });

    expect(verified).toBe(true);
    const step = await loadStep(requestId, UserDeletionStepKey.KiloclawDestroy);
    expect(step?.status).toBe(UserDeletionStepStatus.ManuallyVerified);
    expect(step?.manual_evidence_json?.reason).toBe('Sandbox destroyed manually');
  });

  it('does not mark a succeeded step', async () => {
    const { admin, requestId } = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Customerio,
      status: UserDeletionStepStatus.Succeeded,
    });

    const verified = await markTaskManuallyVerified({
      requestId,
      stepKey: UserDeletionStepKey.Customerio,
      actorKiloUserId: admin.id,
      reason: 'Already done',
      evidence: 'Should be ignored',
    });

    expect(verified).toBe(false);
    const step = await loadStep(requestId, UserDeletionStepKey.Customerio);
    expect(step?.status).toBe(UserDeletionStepStatus.Succeeded);
    expect(step?.manual_evidence_json).toBeNull();
  });

  it('throws when evidence contains @', async () => {
    const { admin, requestId } = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Customerio,
      status: UserDeletionStepStatus.NeedsAttention,
    });

    await expect(
      markTaskManuallyVerified({
        requestId,
        stepKey: UserDeletionStepKey.Customerio,
        actorKiloUserId: admin.id,
        reason: 'Confirmed',
        evidence: 'Deleted person@example.com in Customer.io',
      })
    ).rejects.toThrow('Manual verification evidence must not contain email addresses');
  });

  it('rejects manual verification of anonymize and does not complete the request', async () => {
    const { admin, requestId } = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Anonymize,
      status: UserDeletionStepStatus.NeedsAttention,
    });

    const verified = await markTaskManuallyVerified({
      requestId,
      stepKey: UserDeletionStepKey.Anonymize,
      actorKiloUserId: admin.id,
      reason: 'Confirmed in Cloud admin',
      evidence: 'User row is anonymized',
    });

    expect(verified).toBe(false);
    const step = await loadStep(requestId, UserDeletionStepKey.Anonymize);
    expect(step?.status).toBe(UserDeletionStepStatus.NeedsAttention);
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.anonymized_at).toBeNull();
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
  });
});

describe('shared preflight outcomes', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('promotes a self-service request instead of parking it as protected_self', async () => {
    const user = await insertTestUser({
      google_user_email: `self-service-${crypto.randomUUID()}@example.com`,
    });
    const [result] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: user.id, email: user.google_user_email },
      targets: [{ email: user.google_user_email, trustedUserId: user.id, allowSelf: true }],
    });
    expect(result.status).toBe('enqueued');
    if (result.status !== 'enqueued') throw new Error('expected enqueued');

    const preflight = await runDeletionPreflight(result.requestId);

    expect(preflight).toEqual({ kind: 'promoted', userId: user.id });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, result.requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.InProgress);
    expect(request?.preflight_attention_code).toBeNull();
    const [after] = await db
      .select({ blockedReason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(after?.blockedReason).toMatch(/^deletion-in-progress at /);
  });

  it('writes attention code, one preflight_disposition audit, and request-level activity', async () => {
    const requestId = await enqueueMismatchedIdentityPreflight();

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'attention', code: 'user_identity_mismatch' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.preflight_attention_code).toBe('user_identity_mismatch');
    const audits = await db
      .select()
      .from(user_deletion_audit_events)
      .where(
        and(
          eq(user_deletion_audit_events.request_id, requestId),
          eq(user_deletion_audit_events.event_type, UserDeletionAuditEventType.PreflightDisposition)
        )
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details_json).toEqual({
      disposition: 'needs_attention',
      code: 'user_identity_mismatch',
    });
    const activities = await db
      .select()
      .from(user_deletion_activity)
      .where(eq(user_deletion_activity.request_id, requestId));
    expect(
      activities.some(
        event =>
          event.event_type === 'preflight_needs_attention' &&
          event.details_json.error_code === 'user_identity_mismatch'
      )
    ).toBe(true);
  });

  it('clears the current blocker on manual retry without erasing prior evidence', async () => {
    const { admin, requestId } = await enqueueStuckPreflight();

    const retried = await retryBlockedPreflight({
      requestId,
      actorKiloUserId: admin.id,
      reason: 'Rechecked identity',
    });

    expect(retried).toBe(true);
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.preflight_attention_code).toBeNull();
    const audits = await db
      .select()
      .from(user_deletion_audit_events)
      .where(eq(user_deletion_audit_events.request_id, requestId));
    expect(
      audits.some(event => event.event_type === UserDeletionAuditEventType.PreflightDisposition)
    ).toBe(true);
    expect(audits.some(event => event.event_type === UserDeletionAuditEventType.ManualRetry)).toBe(
      true
    );
    const activities = await db
      .select()
      .from(user_deletion_activity)
      .where(eq(user_deletion_activity.request_id, requestId));
    expect(activities.some(event => event.event_type === 'preflight_needs_attention')).toBe(true);
    expect(activities.some(event => event.event_type === 'manual_retry')).toBe(true);
  });

  it('converts a rejected preflight into durable preflight_throw attention', async () => {
    const requestId = await enqueuePendingRequest();

    const persisted = await persistRejectedPreflight(requestId);

    expect(persisted).toBe(true);
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.preflight_attention_code).toBe('preflight_throw');
    const audits = await db
      .select()
      .from(user_deletion_audit_events)
      .where(
        and(
          eq(user_deletion_audit_events.request_id, requestId),
          eq(user_deletion_audit_events.event_type, UserDeletionAuditEventType.PreflightDisposition)
        )
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details_json.code).toBe('preflight_throw');
  });

  it('does not overwrite a request that is no longer pending', async () => {
    const requestId = await enqueuePendingRequest();
    await db
      .update(user_deletion_requests)
      .set({ status: UserDeletionRequestStatus.InProgress })
      .where(eq(user_deletion_requests.id, requestId));

    expect(await persistRejectedPreflight(requestId)).toBe(false);
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.preflight_attention_code).toBeNull();
  });
});

async function enqueueRunningStep(stepKey: UserDeletionStepKey) {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({
    google_user_email: `running-${stepKey}-${crypto.randomUUID()}@example.com`,
  });
  const [result] = await enqueueUserDeletionTargets({
    actor: { kiloUserId: admin.id },
    targets: [{ email: user.google_user_email, trustedUserId: user.id }],
  });
  expect(result.status).toBe('enqueued');
  if (result.status !== 'enqueued') throw new Error('expected enqueued');
  const claimToken = crypto.randomUUID();
  await db
    .update(user_deletion_requests)
    .set({ status: UserDeletionRequestStatus.InProgress })
    .where(eq(user_deletion_requests.id, result.requestId));
  await db
    .update(user_deletion_steps)
    .set({
      status: UserDeletionStepStatus.Running,
      claim_token: claimToken,
      claimed_until: new Date(Date.now() + 60_000).toISOString(),
    })
    .where(
      and(
        eq(user_deletion_steps.request_id, result.requestId),
        eq(user_deletion_steps.step_key, stepKey)
      )
    );
  return { requestId: result.requestId, claimToken };
}

describe('retryAttentionTask and bulkRetryAttentionTasks', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('retryAttentionTask resets verify_attempt_count while keeping provider checkpoint fields', async () => {
    const { admin, requestId } = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Posthog,
      status: UserDeletionStepStatus.NeedsAttention,
    });
    const checkpointAt = '2026-12-22T12:00:00.000Z';
    await db
      .update(user_deletion_steps)
      .set({
        last_error_code: 'posthog_verify_timeout',
        window_attempt_count: 3,
        progress_json: {
          provider_ref: 'submitted',
          encrypted_resource_ids: 'enc-ids',
          checkpoint_at: checkpointAt,
          verify_attempt_count: 3,
        },
      })
      .where(
        and(
          eq(user_deletion_steps.request_id, requestId),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
        )
      );

    const retried = await retryAttentionTask({
      requestId,
      stepKey: UserDeletionStepKey.Posthog,
      actorKiloUserId: admin.id,
      reason: 'Retry after deploy',
    });

    expect(retried).toBe(true);
    const step = await loadStep(requestId, UserDeletionStepKey.Posthog);
    expect(step?.status).toBe(UserDeletionStepStatus.Pending);
    expect(step?.last_error_code).toBeNull();
    expect(step?.window_attempt_count).toBe(0);
    expect(step?.progress_json).toEqual({
      provider_ref: 'submitted',
      encrypted_resource_ids: 'enc-ids',
      checkpoint_at: checkpointAt,
    });
  });

  it('bulkRetryAttentionTasks retries only matching active step and errorCode, honors limit, and records audit/activity', async () => {
    const first = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Posthog,
      status: UserDeletionStepStatus.NeedsAttention,
    });
    const second = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Posthog,
      status: UserDeletionStepStatus.NeedsAttention,
    });
    const differentError = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Posthog,
      status: UserDeletionStepStatus.NeedsAttention,
    });
    const differentStep = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Substack,
      status: UserDeletionStepStatus.NeedsAttention,
    });
    const completed = await enqueueStuckStep({
      stepKey: UserDeletionStepKey.Posthog,
      status: UserDeletionStepStatus.NeedsAttention,
    });

    for (const requestId of [first.requestId, second.requestId, completed.requestId]) {
      await db
        .update(user_deletion_steps)
        .set({
          last_error_code: 'posthog_verify_timeout',
          progress_json: {
            provider_ref: 'submitted',
            encrypted_resource_ids: 'enc-ids',
            checkpoint_at: '2026-12-22T12:00:00.000Z',
            verify_attempt_count: 3,
          },
        })
        .where(
          and(
            eq(user_deletion_steps.request_id, requestId),
            eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
          )
        );
    }
    await db
      .update(user_deletion_steps)
      .set({ last_error_code: 'posthog_shared_identity' })
      .where(
        and(
          eq(user_deletion_steps.request_id, differentError.requestId),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
        )
      );
    await db
      .update(user_deletion_steps)
      .set({ last_error_code: 'posthog_verify_timeout' })
      .where(
        and(
          eq(user_deletion_steps.request_id, differentStep.requestId),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.Substack)
        )
      );
    await db
      .update(user_deletion_requests)
      .set({
        status: UserDeletionRequestStatus.Completed,
        target_email: null,
        completed_at: new Date().toISOString(),
      })
      .where(eq(user_deletion_requests.id, completed.requestId));

    const batch1 = await bulkRetryAttentionTasks({
      stepKey: UserDeletionStepKey.Posthog,
      errorCode: 'posthog_verify_timeout',
      actorKiloUserId: first.admin.id,
      reason: 'Drain posthog timeout backlog',
      limit: 1,
    });
    expect(batch1.retriedCount).toBe(1);
    expect(batch1.remainingCount).toBe(1);
    expect(batch1.requestIds).toHaveLength(1);

    const batch2 = await bulkRetryAttentionTasks({
      stepKey: UserDeletionStepKey.Posthog,
      errorCode: 'posthog_verify_timeout',
      actorKiloUserId: first.admin.id,
      reason: 'Drain posthog timeout backlog',
      limit: 10,
    });
    expect(batch2.retriedCount).toBe(1);
    expect(batch2.remainingCount).toBe(0);
    expect([...batch1.requestIds, ...batch2.requestIds].sort()).toEqual(
      [first.requestId, second.requestId].sort()
    );

    for (const requestId of [first.requestId, second.requestId]) {
      const step = await loadStep(requestId, UserDeletionStepKey.Posthog);
      expect(step?.status).toBe(UserDeletionStepStatus.Pending);
      expect(step?.last_error_code).toBeNull();
      expect(step?.progress_json).toEqual({
        provider_ref: 'submitted',
        encrypted_resource_ids: 'enc-ids',
        checkpoint_at: '2026-12-22T12:00:00.000Z',
      });
      const audits = await db
        .select()
        .from(user_deletion_audit_events)
        .where(
          and(
            eq(user_deletion_audit_events.request_id, requestId),
            eq(user_deletion_audit_events.event_type, UserDeletionAuditEventType.ManualRetry)
          )
        );
      expect(audits).toHaveLength(1);
      const activities = await db
        .select()
        .from(user_deletion_activity)
        .where(
          and(
            eq(user_deletion_activity.request_id, requestId),
            eq(user_deletion_activity.event_type, 'manual_retry')
          )
        );
      expect(activities).toHaveLength(1);
    }

    expect((await loadStep(differentError.requestId, UserDeletionStepKey.Posthog))?.status).toBe(
      UserDeletionStepStatus.NeedsAttention
    );
    expect((await loadStep(differentStep.requestId, UserDeletionStepKey.Substack))?.status).toBe(
      UserDeletionStepStatus.NeedsAttention
    );
    expect((await loadStep(completed.requestId, UserDeletionStepKey.Posthog))?.status).toBe(
      UserDeletionStepStatus.NeedsAttention
    );

    const empty = await bulkRetryAttentionTasks({
      stepKey: UserDeletionStepKey.Posthog,
      errorCode: 'posthog_verify_timeout',
      actorKiloUserId: first.admin.id,
      reason: 'Nothing left',
    });
    expect(empty).toEqual({ retriedCount: 0, remainingCount: 0, requestIds: [] });
  });
});

async function enqueueStuckStep(params: {
  stepKey: UserDeletionStepKey;
  status: UserDeletionStepStatus;
}) {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({
    google_user_email: `mark-done-${params.stepKey}-${crypto.randomUUID()}@example.com`,
  });
  const [result] = await enqueueUserDeletionTargets({
    actor: { kiloUserId: admin.id },
    targets: [{ email: user.google_user_email, trustedUserId: user.id }],
  });
  expect(result.status).toBe('enqueued');
  if (result.status !== 'enqueued') throw new Error('expected enqueued');
  await db
    .update(user_deletion_steps)
    .set({
      status: params.status,
      last_error_code: 'stuck',
    })
    .where(
      and(
        eq(user_deletion_steps.request_id, result.requestId),
        eq(user_deletion_steps.step_key, params.stepKey)
      )
    );
  return { admin, requestId: result.requestId };
}

async function loadStep(requestId: string, stepKey: UserDeletionStepKey) {
  const [step] = await db
    .select()
    .from(user_deletion_steps)
    .where(
      and(eq(user_deletion_steps.request_id, requestId), eq(user_deletion_steps.step_key, stepKey))
    );
  return step;
}

async function enqueuePendingRequest() {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({
    google_user_email: `preflight-${crypto.randomUUID()}@example.com`,
  });
  const [result] = await enqueueUserDeletionTargets({
    actor: { kiloUserId: admin.id },
    targets: [{ email: user.google_user_email, trustedUserId: user.id }],
  });
  expect(result.status).toBe('enqueued');
  if (result.status !== 'enqueued') throw new Error('expected enqueued');
  return result.requestId;
}

async function enqueueMismatchedIdentityPreflight() {
  const requestId = await enqueuePendingRequest();
  const other = await insertTestUser({
    google_user_email: `other-${crypto.randomUUID()}@example.com`,
  });
  await db
    .update(user_deletion_requests)
    .set({ user_id: other.id })
    .where(eq(user_deletion_requests.id, requestId));
  return requestId;
}

async function enqueueStuckPreflight() {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({
    google_user_email: `preflight-stuck-${crypto.randomUUID()}@example.com`,
  });
  const [result] = await enqueueUserDeletionTargets({
    actor: { kiloUserId: admin.id },
    targets: [{ email: user.google_user_email, trustedUserId: user.id }],
  });
  expect(result.status).toBe('enqueued');
  if (result.status !== 'enqueued') throw new Error('expected enqueued');
  const other = await insertTestUser({
    google_user_email: `other-${crypto.randomUUID()}@example.com`,
  });
  await db
    .update(user_deletion_requests)
    .set({ user_id: other.id })
    .where(eq(user_deletion_requests.id, result.requestId));
  await runDeletionPreflight(result.requestId);
  return { admin, requestId: result.requestId };
}
