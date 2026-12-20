import { and, eq, inArray } from 'drizzle-orm';
import {
  cloud_agent_code_reviews,
  kilocode_users,
  user_deletion_activity,
  user_deletion_audit_events,
  user_deletion_requests,
  user_deletion_steps,
  user_notification_history,
  webhook_events_v2,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import {
  UserDeletionAuditEventType,
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { anonymizeCloudUserData } from '@/lib/user';
import { catalogForVersion, teardownStepKeys } from '@/lib/user/deletion-queue/deletion-catalog';
import { USER_DELETION_CATALOG_VERSION } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  deleteOwnedByUserIdPage,
  OWNED_BY_USER_DELETE_PAGE_SIZE,
} from '@/lib/user/owned-by-user-batch-delete';
import type * as OwnedByUserBatchDelete from '@/lib/user/owned-by-user-batch-delete';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import { persistHandlerOutcome } from '@/lib/user/deletion-queue/deletion-outcomes';
import { runClaimedDeletionTask } from '@/lib/user/deletion-queue/deletion-task-runner';
import { handleAnonymize } from '@/lib/user/deletion-queue/handlers/anonymize';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import * as ClaudeProfileDeletion from '@/lib/claude-billing/delete';
import * as CloudAgentPendingUploads from '@/lib/r2/cloud-agent-pending-uploads';

jest.mock('@/lib/user', () => ({
  anonymizeCloudUserData: jest.fn(async () => undefined),
}));

jest.mock('@/lib/claude-billing/delete', () => {
  const actual = jest.requireActual<typeof ClaudeProfileDeletion>('@/lib/claude-billing/delete');
  return { ...actual, deleteUserClaudeProfiles: jest.fn(actual.deleteUserClaudeProfiles) };
});

jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => ({
  purgeUserPendingUploads: jest.fn(async () => undefined),
}));

jest.mock('@/lib/user/owned-by-user-batch-delete', () => {
  const actual = jest.requireActual(
    '@/lib/user/owned-by-user-batch-delete'
  ) as typeof OwnedByUserBatchDelete;
  return {
    ...actual,
    deleteOwnedByUserIdPage: jest.fn(actual.deleteOwnedByUserIdPage),
  };
});

const anonymizeCloudUserDataMock = jest.mocked(anonymizeCloudUserData);
const deleteOwnedByUserIdPageMock = jest.mocked(deleteOwnedByUserIdPage);
const purgeUserPendingUploadsMock = jest.mocked(CloudAgentPendingUploads.purgeUserPendingUploads);

describe('handleAnonymize', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    anonymizeCloudUserDataMock.mockClear();
    jest
      .mocked(ClaudeProfileDeletion.deleteUserClaudeProfiles)
      .mockReset()
      .mockImplementation(
        jest.requireActual<typeof ClaudeProfileDeletion>('@/lib/claude-billing/delete')
          .deleteUserClaudeProfiles
      );
    deleteOwnedByUserIdPageMock.mockReset();
    deleteOwnedByUserIdPageMock.mockImplementation(
      (jest.requireActual('@/lib/user/owned-by-user-batch-delete') as typeof OwnedByUserBatchDelete)
        .deleteOwnedByUserIdPage
    );
    purgeUserPendingUploadsMock.mockReset();
    purgeUserPendingUploadsMock.mockImplementation(async () => undefined);
  });

  it.each([true, false])(
    'retains local data when remote profile cleanup fails (retryable=%s)',
    async retryable => {
      const { request, step, claimToken } = await prepareRunningAnonymize(
        `profile-cleanup-${crypto.randomUUID()}@example.com`
      );
      jest
        .mocked(ClaudeProfileDeletion.deleteUserClaudeProfiles)
        .mockRejectedValueOnce(new ClaudeProfileDeletion.ClaudeProfileDeletionError(retryable));
      const outcome = await handleAnonymize({
        request,
        step,
        context: handlerContext(request.id, claimToken),
      });
      expect(outcome).toEqual({
        kind: retryable ? 'retry' : 'needs_attention',
        errorCode: 'claude_profile_cleanup_failed',
      });
      expect(deleteOwnedByUserIdPageMock).not.toHaveBeenCalled();
      expect(anonymizeCloudUserDataMock).not.toHaveBeenCalled();
    }
  );

  it('does not mark the step terminal or write generic disposition evidence', async () => {
    const { request, step, claimToken } = await prepareRunningAnonymize(
      `anon-handler-${crypto.randomUUID()}@example.com`
    );

    const outcome = await handleAnonymize({
      request,
      step,
      context: handlerContext(request.id, claimToken),
    });

    expect(outcome).toEqual({ kind: 'succeeded' });
    expect(anonymizeCloudUserDataMock).not.toHaveBeenCalled();
    const [updated] = await db
      .select()
      .from(user_deletion_steps)
      .where(eq(user_deletion_steps.id, step.id));
    expect(updated?.status).toBe(UserDeletionStepStatus.Running);
    expect(updated?.claim_token).toBe(claimToken);
    const audits = await db
      .select()
      .from(user_deletion_audit_events)
      .where(eq(user_deletion_audit_events.request_id, request.id));
    expect(
      audits.some(
        event =>
          event.event_type === UserDeletionAuditEventType.TaskDisposition ||
          event.event_type === UserDeletionAuditEventType.Anonymized
      )
    ).toBe(false);
  });

  it('does not emit user.deleted when the Cloud subject is authoritatively absent', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const email = `absent-${crypto.randomUUID()}@example.com`;
    const hmac = await hmacDeletionEmail(email);
    const [created] = await db
      .insert(user_deletion_requests)
      .values({
        status: UserDeletionRequestStatus.InProgress,
        catalog_version: USER_DELETION_CATALOG_VERSION,
        requested_by_kilo_user_id: admin.id,
        target_email: email,
        target_email_hmac: hmac,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      })
      .returning({ id: user_deletion_requests.id });
    if (!created) throw new Error('expected absent-subject request');
    await db.insert(user_deletion_steps).values(
      catalogForVersion(USER_DELETION_CATALOG_VERSION).map(entry => ({
        request_id: created.id,
        step_key: entry.stepKey,
      }))
    );

    const { request, step } = await loadRequestAndStep(created.id);
    const outcome = await handleAnonymize({
      request,
      step,
      context: handlerContext(request.id, crypto.randomUUID()),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(anonymizeCloudUserDataMock).not.toHaveBeenCalled();
  });

  it('commits webhook and code-review pages before returning succeeded', async () => {
    const { user, request, step, claimToken } = await prepareRunningAnonymize(
      `anon-drain-${crypto.randomUUID()}@example.com`
    );
    await insertWebhookEvents(user.id, 3);
    await insertCodeReviews(user.id, 1);

    const outcome = await handleAnonymize({
      request,
      step,
      context: handlerContext(request.id, claimToken),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 4 } });
    expect(await countOwnedWebhookEvents(user.id)).toBe(0);
    expect(await countOwnedCodeReviews(user.id)).toBe(0);
  });

  it('pre-drains bulky rows and blocked_by links before returning succeeded', async () => {
    const { user, request, step, claimToken } = await prepareRunningAnonymize(
      `anon-predrain-${crypto.randomUUID()}@example.com`
    );
    const blocked = await insertTestUser({
      google_user_email: `anon-blocked-${crypto.randomUUID()}@example.com`,
    });
    await db
      .update(kilocode_users)
      .set({ blocked_by_kilo_user_id: user.id, blocked_reason: 'abuse' })
      .where(eq(kilocode_users.id, blocked.id));
    await db.insert(user_notification_history).values({
      user_id: user.id,
      category: 'chatMessages',
      push_type: 'chat.message',
      payload: { type: 'chat.message' },
      fallback_title: 'Kilo',
      fallback_body: 'New message',
      idempotency_key: `anon-predrain-${crypto.randomUUID()}`,
      dedupe_bucket: Math.floor(Date.now() / 3_600_000),
    });

    const outcome = await handleAnonymize({
      request,
      step,
      context: handlerContext(request.id, claimToken),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(
      await db
        .select({ id: user_notification_history.id })
        .from(user_notification_history)
        .where(eq(user_notification_history.user_id, user.id))
    ).toHaveLength(0);
    const [updated] = await db
      .select({ blockedBy: kilocode_users.blocked_by_kilo_user_id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, blocked.id));
    expect(updated?.blockedBy).toBeNull();
  });

  it('does not purge uploads when the claim was lost before the purge', async () => {
    const { request, step, claimToken } = await prepareRunningAnonymize(
      `anon-claim-lost-${crypto.randomUUID()}@example.com`
    );
    await db
      .update(user_deletion_steps)
      .set({ claim_token: crypto.randomUUID() })
      .where(eq(user_deletion_steps.id, step.id));

    const outcome = await handleAnonymize({
      request,
      step,
      context: handlerContext(request.id, claimToken),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'claim_lost',
      httpStatusClass: 'error',
    });
    expect(purgeUserPendingUploadsMock).not.toHaveBeenCalled();
  });

  it('purges uploads before the final remaining-time check', async () => {
    const { user, request, step, claimToken } = await prepareRunningAnonymize(
      `anon-purge-before-time-${crypto.randomUUID()}@example.com`
    );
    let remaining = 60_000;
    purgeUserPendingUploadsMock.mockImplementationOnce(async () => {
      remaining = 5_000;
    });

    const outcome = await handleAnonymize({
      request,
      step,
      context: { ...handlerContext(request.id, claimToken), remainingMs: () => remaining },
    });

    expect(outcome.kind).toBe('continue');
    expect(purgeUserPendingUploadsMock).toHaveBeenCalledWith(user.id);
  });

  it('returns retry when the claim is lost while purging uploads', async () => {
    const { request, step, claimToken } = await prepareRunningAnonymize(
      `anon-claim-lost-purge-${crypto.randomUUID()}@example.com`
    );
    purgeUserPendingUploadsMock.mockImplementationOnce(async () => {
      await db
        .update(user_deletion_steps)
        .set({ claim_token: crypto.randomUUID() })
        .where(eq(user_deletion_steps.id, step.id));
    });

    const outcome = await handleAnonymize({
      request,
      step,
      context: handlerContext(request.id, claimToken),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'claim_lost',
      httpStatusClass: 'error',
    });
    expect(purgeUserPendingUploadsMock).toHaveBeenCalledTimes(1);
  });

  it('returns continue after a committed page when the claim is out of time', async () => {
    const { user, request, step, claimToken } = await prepareRunningAnonymize(
      `anon-continue-${crypto.randomUUID()}@example.com`
    );
    await insertWebhookEvents(user.id, OWNED_BY_USER_DELETE_PAGE_SIZE + 1);
    let remainingCalls = 0;
    const context = {
      ...handlerContext(request.id, claimToken),
      remainingMs: () => {
        remainingCalls += 1;
        return remainingCalls >= 3 ? 5_000 : 60_000;
      },
    };

    const outcome = await handleAnonymize({ request, step, context });

    expect(outcome).toEqual({
      kind: 'continue',
      progress: { processed_count: OWNED_BY_USER_DELETE_PAGE_SIZE },
    });
    expect(await countOwnedWebhookEvents(user.id)).toBe(1);
  });

  it('retries with anonymize_page_timeout when a page hits statement timeout', async () => {
    const { request, step, claimToken } = await prepareRunningAnonymize(
      `anon-timeout-${crypto.randomUUID()}@example.com`
    );
    deleteOwnedByUserIdPageMock.mockRejectedValueOnce(
      Object.assign(new Error('timeout'), { code: '57014' })
    );

    const outcome = await handleAnonymize({
      request,
      step,
      context: handlerContext(request.id, claimToken),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'anonymize_page_timeout',
      httpStatusClass: 'error',
      progress: {},
    });
  });
});

describe('anonymize shared persistence', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    anonymizeCloudUserDataMock.mockClear();
  });

  it('commits the Cloud scrub, anonymized_at, terminal step, audits, and activity together', async () => {
    const { request, claimToken } = await prepareRunningAnonymize(
      `anon-runner-${crypto.randomUUID()}@example.com`
    );

    const result = await runClaimedDeletionTask({
      stepId: (await loadRequestAndStep(request.id)).step.id,
      claimToken,
      deadlineAt: Date.now() + 60_000,
    });

    expect(result.kind).toBe('applied');
    expect(anonymizeCloudUserDataMock).toHaveBeenCalledTimes(1);
    const [updated] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, request.id));
    expect(updated?.anonymized_at).toBeTruthy();
    const step = await loadRequestAndStep(request.id);
    expect(step.step.status).toBe(UserDeletionStepStatus.Succeeded);
    expect(step.step.claim_token).toBeNull();
    const audits = await db
      .select()
      .from(user_deletion_audit_events)
      .where(eq(user_deletion_audit_events.request_id, request.id));
    expect(audits.some(event => event.event_type === UserDeletionAuditEventType.Anonymized)).toBe(
      true
    );
    expect(
      audits.some(
        event =>
          event.event_type === UserDeletionAuditEventType.TaskDisposition &&
          event.subject_key === `${UserDeletionStepKey.Anonymize}:succeeded`
      )
    ).toBe(true);
    const activities = await db
      .select()
      .from(user_deletion_activity)
      .where(eq(user_deletion_activity.request_id, request.id));
    expect(activities.some(event => event.event_type === 'succeeded')).toBe(true);
  });

  it('rolls back request writes when anonymizeCloudUserData throws', async () => {
    const { request, step, claimToken } = await prepareRunningAnonymize(
      `anon-throw-${crypto.randomUUID()}@example.com`
    );
    anonymizeCloudUserDataMock.mockRejectedValueOnce(new Error('scrub failed'));

    await expect(
      persistHandlerOutcome({
        requestId: request.id,
        stepKey: UserDeletionStepKey.Anonymize,
        claimToken,
        outcome: { kind: 'succeeded' },
        handlerDeadlineAt: Date.now() + 60_000,
      })
    ).rejects.toThrow('scrub failed');

    const [updatedRequest] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, request.id));
    expect(updatedRequest?.anonymized_at).toBeNull();
    const [updatedStep] = await db
      .select()
      .from(user_deletion_steps)
      .where(eq(user_deletion_steps.id, step.id));
    expect(updatedStep?.status).toBe(UserDeletionStepStatus.Running);
    expect(updatedStep?.claim_token).toBe(claimToken);
  });

  it('does not scrub or emit when the claim is lost', async () => {
    const { request } = await prepareRunningAnonymize(
      `anon-lost-${crypto.randomUUID()}@example.com`
    );

    const result = await persistHandlerOutcome({
      requestId: request.id,
      stepKey: UserDeletionStepKey.Anonymize,
      claimToken: crypto.randomUUID(),
      outcome: { kind: 'succeeded' },
      handlerDeadlineAt: Date.now() + 60_000,
    });

    expect(result).toEqual({ kind: 'stale_claim' });
    expect(anonymizeCloudUserDataMock).not.toHaveBeenCalled();
  });

  it('records teardown_incomplete without scrubbing when teardown is no longer complete', async () => {
    const { request, claimToken } = await prepareRunningAnonymize(
      `anon-teardown-${crypto.randomUUID()}@example.com`
    );
    await db
      .update(user_deletion_steps)
      .set({ status: UserDeletionStepStatus.Pending })
      .where(
        and(
          eq(user_deletion_steps.request_id, request.id),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.Customerio)
        )
      );

    const result = await persistHandlerOutcome({
      requestId: request.id,
      stepKey: UserDeletionStepKey.Anonymize,
      claimToken,
      outcome: { kind: 'succeeded' },
      handlerDeadlineAt: Date.now() + 60_000,
    });

    expect(result.kind).toBe('applied');
    if (result.kind === 'applied') {
      expect(result.effectiveOutcome).toEqual({
        kind: 'needs_attention',
        errorCode: 'teardown_incomplete',
      });
    }
    expect(anonymizeCloudUserDataMock).not.toHaveBeenCalled();
  });

  it('does not emit user.deleted when replaying an already-terminal step', async () => {
    const { request, claimToken } = await prepareRunningAnonymize(
      `anon-replay-${crypto.randomUUID()}@example.com`
    );
    const first = await persistHandlerOutcome({
      requestId: request.id,
      stepKey: UserDeletionStepKey.Anonymize,
      claimToken,
      outcome: { kind: 'succeeded' },
      handlerDeadlineAt: Date.now() + 60_000,
    });
    expect(first.kind).toBe('applied');
    anonymizeCloudUserDataMock.mockClear();

    const replay = await persistHandlerOutcome({
      requestId: request.id,
      stepKey: UserDeletionStepKey.Anonymize,
      claimToken,
      outcome: { kind: 'succeeded' },
      handlerDeadlineAt: Date.now() + 60_000,
    });
    expect(replay.kind).toBe('already_terminal');
    expect(anonymizeCloudUserDataMock).not.toHaveBeenCalled();
  });
});

function handlerContext(requestId: string, claimToken: string): DeletionHandlerContext {
  return {
    requestId,
    stepKey: UserDeletionStepKey.Anonymize,
    claimToken,
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
}

async function loadRequestAndStep(
  requestId: string
): Promise<{ request: UserDeletionRequest; step: UserDeletionStep }> {
  const [request] = await db
    .select()
    .from(user_deletion_requests)
    .where(eq(user_deletion_requests.id, requestId));
  const [step] = await db
    .select()
    .from(user_deletion_steps)
    .where(
      and(
        eq(user_deletion_steps.request_id, requestId),
        eq(user_deletion_steps.step_key, UserDeletionStepKey.Anonymize)
      )
    );
  if (!request || !step) throw new Error('expected deletion request and anonymize step');
  return { request, step };
}

async function prepareRunningAnonymize(userEmail: string) {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({ google_user_email: userEmail });
  const [enqueued] = await enqueueUserDeletionTargets({
    actor: { kiloUserId: admin.id },
    targets: [{ email: user.google_user_email, trustedUserId: user.id }],
  });
  expect(enqueued.status).toBe('enqueued');
  if (enqueued.status !== 'enqueued') throw new Error('expected enqueued');

  const claimToken = crypto.randomUUID();
  await db
    .update(user_deletion_requests)
    .set({ status: UserDeletionRequestStatus.InProgress })
    .where(eq(user_deletion_requests.id, enqueued.requestId));
  await db
    .update(user_deletion_steps)
    .set({ status: UserDeletionStepStatus.Succeeded })
    .where(
      and(
        eq(user_deletion_steps.request_id, enqueued.requestId),
        inArray(user_deletion_steps.step_key, [...teardownStepKeys()])
      )
    );
  await db
    .update(user_deletion_steps)
    .set({
      status: UserDeletionStepStatus.Running,
      claim_token: claimToken,
      claimed_until: new Date(Date.now() + 60_000).toISOString(),
    })
    .where(
      and(
        eq(user_deletion_steps.request_id, enqueued.requestId),
        eq(user_deletion_steps.step_key, UserDeletionStepKey.Anonymize)
      )
    );

  const { request, step } = await loadRequestAndStep(enqueued.requestId);
  return { user, request, step, claimToken };
}

async function insertWebhookEvents(userId: string, count: number): Promise<void> {
  await db.insert(webhook_events_v2).values(
    Array.from({ length: count }, (_, index) => ({
      owned_by_user_id: userId,
      platform: 'github',
      event_type: 'push',
      event_action: 'created',
      payload: { index },
      headers: {},
      event_signature: `sig-${userId}-${index}-${crypto.randomUUID()}`,
    }))
  );
}

async function insertCodeReviews(userId: string, count: number): Promise<void> {
  await db.insert(cloud_agent_code_reviews).values(
    Array.from({ length: count }, (_, index) => {
      const id = crypto.randomUUID();
      return {
        id,
        owned_by_user_id: userId,
        repo_full_name: `anon-test/repo-${id}`,
        pr_number: index + 1,
        pr_url: `https://example.com/anon-test/repo-${id}/pull/${index + 1}`,
        pr_title: 'Test PR',
        pr_author: 'author',
        base_ref: 'main',
        head_ref: `feature-${id}`,
        head_sha: id.replaceAll('-', ''),
        platform: 'github' as const,
        status: 'completed',
      };
    })
  );
}

async function countOwnedWebhookEvents(userId: string): Promise<number> {
  const rows = await db
    .select({ id: webhook_events_v2.id })
    .from(webhook_events_v2)
    .where(eq(webhook_events_v2.owned_by_user_id, userId));
  return rows.length;
}

async function countOwnedCodeReviews(userId: string): Promise<number> {
  const rows = await db
    .select({ id: cloud_agent_code_reviews.id })
    .from(cloud_agent_code_reviews)
    .where(eq(cloud_agent_code_reviews.owned_by_user_id, userId));
  return rows.length;
}
