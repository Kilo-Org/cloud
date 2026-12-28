import { and, eq, inArray, sql } from 'drizzle-orm';
import {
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
import { USER_DELETION_CATALOG_VERSION } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { catalogForVersion, teardownStepKeys } from '@/lib/user/deletion-queue/deletion-catalog';
import {
  advanceDeletionGates,
  sweepUnclaimableDeletionGates,
} from '@/lib/user/deletion-queue/deletion-completion';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import { persistHandlerOutcome } from '@/lib/user/deletion-queue/deletion-outcomes';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

describe('deletion completion gates', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('moves a v2 request to finalizing after teardown and anonymize succeed', async () => {
    const requestId = await enqueueEmailOnly();
    await setRequestStatus(requestId, UserDeletionRequestStatus.InProgress);
    await setStepsStatus(requestId, [...teardownStepKeys(2), UserDeletionStepKey.Anonymize], {
      status: UserDeletionStepStatus.NotApplicable,
    });

    await advanceDeletionGates(requestId);

    const request = await loadRequest(requestId);
    expect(request?.status).toBe(UserDeletionRequestStatus.Finalizing);
    expect(request?.anonymized_at).toBeNull();
  });

  it('completes a finalizing v2 request after every catalog task is persisted', async () => {
    const requestId = await enqueueEmailOnly();
    await setRequestStatus(requestId, UserDeletionRequestStatus.Finalizing);
    await setStepsStatus(
      requestId,
      catalogForVersion(2)
        .map(entry => entry.stepKey)
        .filter(key => key !== UserDeletionStepKey.PylonContact),
      { status: UserDeletionStepStatus.NotApplicable }
    );
    const claimToken = crypto.randomUUID();
    await setStepsStatus(requestId, [UserDeletionStepKey.PylonContact], {
      status: UserDeletionStepStatus.Running,
      claim_token: claimToken,
      claimed_until: new Date(Date.now() + 60_000).toISOString(),
    });

    const persisted = await persistHandlerOutcome({
      requestId,
      stepKey: UserDeletionStepKey.PylonContact,
      claimToken,
      outcome: { kind: 'not_applicable' },
    });

    expect(persisted.kind).toBe('applied');
    const request = await loadRequest(requestId);
    expect(request?.status).toBe(UserDeletionRequestStatus.Completed);
  });

  it('holds finalizing until the API request log and KFactory teardown steps succeed', async () => {
    const requestId = await enqueueEmailOnly(USER_DELETION_CATALOG_VERSION);
    await setRequestStatus(requestId, UserDeletionRequestStatus.InProgress);
    const otherTeardown = teardownStepKeys(USER_DELETION_CATALOG_VERSION).filter(
      stepKey =>
        stepKey !== UserDeletionStepKey.ApiRequestLogs &&
        stepKey !== UserDeletionStepKey.KfactoryData
    );
    await setStepsStatus(requestId, [...otherTeardown, UserDeletionStepKey.Anonymize], {
      status: UserDeletionStepStatus.NotApplicable,
    });

    await advanceDeletionGates(requestId);
    expect((await loadRequest(requestId))?.status).toBe(UserDeletionRequestStatus.InProgress);

    await setStepsStatus(
      requestId,
      [UserDeletionStepKey.ApiRequestLogs, UserDeletionStepKey.KfactoryData],
      { status: UserDeletionStepStatus.Succeeded }
    );
    await advanceDeletionGates(requestId);
    expect((await loadRequest(requestId))?.status).toBe(UserDeletionRequestStatus.Finalizing);
  });

  it('completes a current-catalog request after Iterable and every catalog task is persisted', async () => {
    const requestId = await enqueueEmailOnly(USER_DELETION_CATALOG_VERSION);
    await setRequestStatus(requestId, UserDeletionRequestStatus.Finalizing);
    await setStepsStatus(
      requestId,
      catalogForVersion(USER_DELETION_CATALOG_VERSION)
        .map(entry => entry.stepKey)
        .filter(key => key !== UserDeletionStepKey.PylonContact),
      { status: UserDeletionStepStatus.NotApplicable }
    );
    const claimToken = crypto.randomUUID();
    await setStepsStatus(requestId, [UserDeletionStepKey.PylonContact], {
      status: UserDeletionStepStatus.Running,
      claim_token: claimToken,
      claimed_until: new Date(Date.now() + 60_000).toISOString(),
    });

    const persisted = await persistHandlerOutcome({
      requestId,
      stepKey: UserDeletionStepKey.PylonContact,
      claimToken,
      outcome: { kind: 'not_applicable' },
    });

    expect(persisted.kind).toBe('applied');
    const request = await loadRequest(requestId);
    expect(request?.status).toBe(UserDeletionRequestStatus.Completed);
  });

  it.each([
    UserDeletionStepStatus.Pending,
    UserDeletionStepStatus.RetryWait,
    UserDeletionStepStatus.NeedsAttention,
    UserDeletionStepStatus.Running,
  ])('completes without waiting for a historical CSA row in %s status', async status => {
    const requestId = await enqueueEmailOnly();
    await setRequestStatus(requestId, UserDeletionRequestStatus.Finalizing);
    await setStepsStatus(
      requestId,
      catalogForVersion(2).map(entry => entry.stepKey),
      { status: UserDeletionStepStatus.Succeeded }
    );
    const claimToken = status === UserDeletionStepStatus.Running ? crypto.randomUUID() : null;
    const claimedUntil = claimToken ? new Date(Date.now() + 60_000).toISOString() : null;
    await db.insert(user_deletion_steps).values({
      request_id: requestId,
      step_key: UserDeletionStepKey.CsaSupportDb,
      status,
      claim_token: claimToken,
      claimed_until: claimedUntil,
    });

    await advanceDeletionGates(requestId);

    const request = await loadRequest(requestId);
    expect(request?.status).toBe(UserDeletionRequestStatus.Completed);
    expect(request?.target_email).toBeNull();
    const [legacyStep] = await db
      .select()
      .from(user_deletion_steps)
      .where(
        and(
          eq(user_deletion_steps.request_id, requestId),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.CsaSupportDb)
        )
      );
    expect(legacyStep).toMatchObject({ status, claim_token: claimToken });
    if (claimedUntil) {
      expect(new Date(legacyStep.claimed_until ?? '').toISOString()).toBe(claimedUntil);
    }
  });

  it('does not scrub or complete a new v2 request while completion email is pending', async () => {
    const requestId = await enqueueEmailOnly();
    await setRequestStatus(requestId, UserDeletionRequestStatus.Finalizing);
    await setStepsStatus(
      requestId,
      catalogForVersion(2)
        .map(entry => entry.stepKey)
        .filter(key => key !== UserDeletionStepKey.CompletionEmail),
      { status: UserDeletionStepStatus.NotApplicable }
    );

    await advanceDeletionGates(requestId);

    const blocked = await loadRequest(requestId);
    expect(blocked?.status).toBe(UserDeletionRequestStatus.Finalizing);
    expect(blocked?.target_email).toBeTruthy();

    await setStepsStatus(requestId, [UserDeletionStepKey.CompletionEmail], {
      status: UserDeletionStepStatus.NotApplicable,
    });
    await advanceDeletionGates(requestId);

    const completed = await loadRequest(requestId);
    expect(completed?.status).toBe(UserDeletionRequestStatus.Completed);
    expect(completed?.target_email).toBeNull();
  });

  it('completes a pre-deployment v2 request without a completion email row', async () => {
    const requestId = await enqueueEmailOnly();
    await db
      .delete(user_deletion_steps)
      .where(
        and(
          eq(user_deletion_steps.request_id, requestId),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.CompletionEmail)
        )
      );
    await setRequestStatus(requestId, UserDeletionRequestStatus.Finalizing);
    await setStepsStatus(
      requestId,
      catalogForVersion(2)
        .map(entry => entry.stepKey)
        .filter(key => key !== UserDeletionStepKey.CompletionEmail),
      { status: UserDeletionStepStatus.Succeeded }
    );

    await advanceDeletionGates(requestId);

    const request = await loadRequest(requestId);
    expect(request?.status).toBe(UserDeletionRequestStatus.Completed);
    expect(request?.target_email).toBeNull();
  });

  it('does not scrub or complete a request missing a required finalization task', async () => {
    const requestId = await enqueueEmailOnly();
    await setRequestStatus(requestId, UserDeletionRequestStatus.Finalizing);
    await setStepsStatus(
      requestId,
      catalogForVersion(2).map(entry => entry.stepKey),
      { status: UserDeletionStepStatus.Succeeded }
    );
    await db
      .delete(user_deletion_steps)
      .where(
        and(
          eq(user_deletion_steps.request_id, requestId),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.PylonContact)
        )
      );

    await expect(advanceDeletionGates(requestId)).rejects.toThrow(
      `missing required step ${UserDeletionStepKey.PylonContact}`
    );

    const request = await loadRequest(requestId);
    expect(request?.status).toBe(UserDeletionRequestStatus.Finalizing);
    expect(request?.target_email).toBeTruthy();
  });

  it('advances and completes both gates in a single transaction', async () => {
    const requestId = await enqueueEmailOnly();
    await setRequestStatus(requestId, UserDeletionRequestStatus.InProgress);
    await setStepsStatus(
      requestId,
      catalogForVersion(2).map(entry => entry.stepKey),
      { status: UserDeletionStepStatus.Succeeded }
    );

    const transactionSpy = jest.spyOn(db, 'transaction');
    try {
      await advanceDeletionGates(requestId);
      expect(transactionSpy).toHaveBeenCalledTimes(1);
    } finally {
      transactionSpy.mockRestore();
    }

    const request = await loadRequest(requestId);
    expect(request?.status).toBe(UserDeletionRequestStatus.Completed);
    expect(request?.target_email).toBeNull();

    const [auditTiming] = await db
      .select({
        ordered: sql<boolean>`
          max(${user_deletion_audit_events.created_at}) FILTER (
            WHERE ${user_deletion_audit_events.event_type} = ${UserDeletionAuditEventType.Completed}
          ) > max(${user_deletion_audit_events.created_at}) FILTER (
            WHERE ${user_deletion_audit_events.event_type} = ${UserDeletionAuditEventType.ReadyForCustomerReply}
          )
        `,
      })
      .from(user_deletion_audit_events)
      .where(eq(user_deletion_audit_events.request_id, requestId));
    expect(auditTiming?.ordered).toBe(true);

    const [activityTiming] = await db
      .select({
        ordered: sql<boolean>`
          max(${user_deletion_activity.created_at}) FILTER (
            WHERE ${user_deletion_activity.event_type} = 'completed'
          ) > max(${user_deletion_activity.created_at}) FILTER (
            WHERE ${user_deletion_activity.event_type} = 'finalizing'
          )
        `,
      })
      .from(user_deletion_activity)
      .where(eq(user_deletion_activity.request_id, requestId));
    expect(activityTiming?.ordered).toBe(true);
  });

  it('recovers a stuck finalizing request via the unclaimable sweep', async () => {
    const requestId = await enqueueEmailOnly();
    await setRequestStatus(requestId, UserDeletionRequestStatus.Finalizing);
    await setStepsStatus(
      requestId,
      catalogForVersion(2).map(entry => entry.stepKey),
      { status: UserDeletionStepStatus.Succeeded }
    );

    await sweepUnclaimableDeletionGates(Date.now() + 40_000);

    const request = await loadRequest(requestId);
    expect(request?.status).toBe(UserDeletionRequestStatus.Completed);
  });

  it('recovers an in-progress v2 request to finalizing via the sweep', async () => {
    const requestId = await enqueueEmailOnly();
    await setRequestStatus(requestId, UserDeletionRequestStatus.InProgress);
    await setStepsStatus(requestId, [...teardownStepKeys(2), UserDeletionStepKey.Anonymize], {
      status: UserDeletionStepStatus.NotApplicable,
    });

    await sweepUnclaimableDeletionGates(Date.now() + 40_000);

    const request = await loadRequest(requestId);
    expect(request?.status).toBe(UserDeletionRequestStatus.Finalizing);
  });
});

async function enqueueEmailOnly(catalogVersion = 2): Promise<string> {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({
    google_user_email: `email-only-${crypto.randomUUID()}@example.com`,
  });
  const [result] = await enqueueUserDeletionTargets({
    actor: { kiloUserId: admin.id },
    targets: [{ email: user.google_user_email }],
    catalogVersion,
  });
  expect(result.status).toBe('enqueued');
  if (result.status !== 'enqueued') throw new Error('expected enqueued');
  return result.requestId;
}

async function setRequestStatus(requestId: string, status: UserDeletionRequestStatus) {
  await db
    .update(user_deletion_requests)
    .set({ status })
    .where(eq(user_deletion_requests.id, requestId));
}

async function setStepsStatus(
  requestId: string,
  stepKeys: readonly UserDeletionStepKey[],
  values: {
    status: UserDeletionStepStatus;
    claim_token?: string | null;
    claimed_until?: string | null;
  }
) {
  await db
    .update(user_deletion_steps)
    .set({
      status: values.status,
      claim_token: values.claim_token ?? null,
      claimed_until: values.claimed_until ?? null,
    })
    .where(
      and(
        eq(user_deletion_steps.request_id, requestId),
        inArray(user_deletion_steps.step_key, [...stepKeys])
      )
    );
}

async function loadRequest(requestId: string) {
  const [request] = await db
    .select()
    .from(user_deletion_requests)
    .where(eq(user_deletion_requests.id, requestId));
  return request;
}
