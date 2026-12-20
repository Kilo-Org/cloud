import '@/tests/setup/mock-device-session-realtime';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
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
import { cleanupDbForTest, db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { anonymizeCloudUserData } from '@/lib/user';
import { lockAccountErasure } from '@/lib/user/account-erasure-lock';
import { teardownStepKeys } from '@/lib/user/deletion-queue/deletion-catalog';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import {
  markTaskManuallyVerified,
  persistHandlerOutcome,
  persistRejectedPreflight,
  retryBlockedPreflight,
} from '@/lib/user/deletion-queue/deletion-outcomes';
import { runDeletionPreflight } from '@/lib/user/deletion-queue/deletion-preflight';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

describe('account erasure locking', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('serializes common erasures with an exclusive 1-arg erasure lock holder', async () => {
    const user = await insertTestUser();
    let release: () => void = () => {};
    const hold = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const firstEntered = new Promise<void>(resolve => {
      entered = resolve;
    });
    const firstErasure = db.transaction(async tx => {
      await anonymizeCloudUserData(tx, user.id);
      entered();
      await hold;
    });
    try {
      await firstEntered;
      await expect(
        db.transaction(async tx => {
          await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
          await tx.execute(sql`
            SELECT pg_advisory_xact_lock(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}))
          `);
        })
      ).rejects.toThrow();
    } finally {
      release();
      await firstErasure;
    }
  });

  it('serializes concurrent erasures of the same user', async () => {
    const user = await insertTestUser();
    let release: () => void = () => {};
    const hold = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const firstEntered = new Promise<void>(resolve => {
      entered = resolve;
    });
    const firstErasure = db.transaction(async tx => {
      await anonymizeCloudUserData(tx, user.id);
      entered();
      await hold;
    });
    try {
      await firstEntered;
      await expect(
        db.transaction(async tx => {
          await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
          await anonymizeCloudUserData(tx, user.id);
        })
      ).rejects.toThrow();
    } finally {
      release();
      await firstErasure;
    }
  });

  it('completes concurrent erasures of mutually blocked users without deadlock', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    await db
      .update(kilocode_users)
      .set({ blocked_by_kilo_user_id: first.id, blocked_reason: 'abuse' })
      .where(eq(kilocode_users.id, second.id));
    await db
      .update(kilocode_users)
      .set({ blocked_by_kilo_user_id: second.id, blocked_reason: 'abuse' })
      .where(eq(kilocode_users.id, first.id));

    const results = await Promise.allSettled([
      db.transaction(tx => anonymizeCloudUserData(tx, first.id)),
      db.transaction(tx => anonymizeCloudUserData(tx, second.id)),
    ]);

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
  });

  it('clears cross-user blocked_by references before locking the erased row', async () => {
    const erasing = await insertTestUser();
    const blocked = await insertTestUser();
    await db
      .update(kilocode_users)
      .set({ blocked_by_kilo_user_id: erasing.id, blocked_reason: 'abuse' })
      .where(eq(kilocode_users.id, blocked.id));

    await db.transaction(tx => anonymizeCloudUserData(tx, erasing.id));

    const [row] = await db
      .select({ blockedBy: kilocode_users.blocked_by_kilo_user_id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, blocked.id));
    expect(row?.blockedBy).toBeNull();
  });

  it('does not repeat lock queries when re-entered in the same transaction', async () => {
    const executed: unknown[] = [];
    let selects = 0;
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              selects += 1;
              return [];
            },
          }),
        }),
      }),
      execute: async (query: unknown) => {
        executed.push(query);
        return { rows: [] };
      },
    } as unknown as DrizzleTransaction;

    await lockAccountErasure(tx, 'reentrant-user');
    await lockAccountErasure(tx, 'reentrant-user');

    expect(selects).toBe(1);
    expect(executed).toHaveLength(2);
  });

  it('completes distinct-user erasures concurrently without a global lock', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    let release: () => void = () => {};
    const hold = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const firstEntered = new Promise<void>(resolve => {
      entered = resolve;
    });
    const firstErasure = db.transaction(async tx => {
      await anonymizeCloudUserData(tx, first.id);
      entered();
      await hold;
    });
    try {
      await firstEntered;
      await db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
        await anonymizeCloudUserData(tx, second.id);
      });
    } finally {
      release();
      await firstErasure;
    }

    const [erased] = await db
      .select({
        id: kilocode_users.id,
        email: kilocode_users.google_user_email,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, second.id));
    expect(erased?.email).toBe(`deleted+${second.id}@deleted.invalid`);
  });

  it('takes the global fallback lock when blocked_by links appear after the shared lock', async () => {
    const erasing = await insertTestUser();
    const blocked = await insertTestUser();

    await db.transaction(async tx => {
      await lockAccountErasure(tx, erasing.id);
      // Simulate a blocked_by link created after lockAccountErasure's pre-check.
      await db
        .update(kilocode_users)
        .set({ blocked_by_kilo_user_id: erasing.id, blocked_reason: 'abuse' })
        .where(eq(kilocode_users.id, blocked.id));
      await anonymizeCloudUserData(tx, erasing.id);
    });

    const [erased] = await db
      .select({
        email: kilocode_users.google_user_email,
        blockedBy: kilocode_users.blocked_by_kilo_user_id,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, erasing.id));
    expect(erased).toEqual({
      email: `deleted+${erasing.id}@deleted.invalid`,
      blockedBy: null,
    });
    const [stillBlocked] = await db
      .select({ blockedBy: kilocode_users.blocked_by_kilo_user_id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, blocked.id));
    expect(stillBlocked?.blockedBy).toBeNull();
  });

  it('completes concurrent persisted erasures when blocked_by links appear after the lock pre-check', async () => {
    const first = await prepareRunningAnonymize('persist-blocked-first');
    const second = await prepareRunningAnonymize('persist-blocked-second');

    let releaseGate: () => void = () => {};
    const gateHeld = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    let signalGateAcquired: () => void = () => {};
    const gateAcquired = new Promise<void>(resolve => {
      signalGateAcquired = resolve;
    });
    const gate = db.transaction(async tx => {
      await tx.execute(sql`
          SELECT pg_advisory_xact_lock(
            hashtext(${ACCOUNT_ERASURE_LOCK_KEY}),
            hashtext(${first.user.id})
          )
        `);
      await tx.execute(sql`
          SELECT pg_advisory_xact_lock(
            hashtext(${ACCOUNT_ERASURE_LOCK_KEY}),
            hashtext(${second.user.id})
          )
        `);
      signalGateAcquired();
      await gateHeld;
    });

    let outcomes: ReturnType<typeof persistAnonymizeOutcomes> | undefined;
    try {
      await gateAcquired;
      outcomes = persistAnonymizeOutcomes(first, second);
      await waitForWaitingAdvisoryLocks(2);
      await db
        .update(kilocode_users)
        .set({ blocked_by_kilo_user_id: first.user.id, blocked_reason: 'abuse' })
        .where(eq(kilocode_users.id, second.user.id));
      await db
        .update(kilocode_users)
        .set({ blocked_by_kilo_user_id: second.user.id, blocked_reason: 'abuse' })
        .where(eq(kilocode_users.id, first.user.id));
      releaseGate();

      const results = await outcomes;
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
      const rows = await db
        .select({
          id: kilocode_users.id,
          email: kilocode_users.google_user_email,
          blockedBy: kilocode_users.blocked_by_kilo_user_id,
        })
        .from(kilocode_users)
        .where(inArray(kilocode_users.id, [first.user.id, second.user.id]));
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            id: first.user.id,
            email: `deleted+${first.user.id}@deleted.invalid`,
            blockedBy: null,
          },
          {
            id: second.user.id,
            email: `deleted+${second.user.id}@deleted.invalid`,
            blockedBy: null,
          },
        ])
      );
    } finally {
      releaseGate();
      if (outcomes) await outcomes.catch(() => undefined);
      await gate.catch(() => undefined);
    }
  }, 15_000);
});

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

function persistAnonymizeOutcomes(
  first: { requestId: string; claimToken: string },
  second: { requestId: string; claimToken: string }
) {
  const handlerDeadlineAt = Date.now() + 60_000;
  return Promise.allSettled([
    persistHandlerOutcome({
      requestId: first.requestId,
      stepKey: UserDeletionStepKey.Anonymize,
      claimToken: first.claimToken,
      outcome: { kind: 'succeeded' },
      handlerDeadlineAt,
    }),
    persistHandlerOutcome({
      requestId: second.requestId,
      stepKey: UserDeletionStepKey.Anonymize,
      claimToken: second.claimToken,
      outcome: { kind: 'succeeded' },
      handlerDeadlineAt,
    }),
  ]);
}

async function waitForWaitingAdvisoryLocks(expected: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await db.execute(sql`
      SELECT count(*)::int AS waiting
      FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
    `);
    const row = result.rows[0] as { waiting: number } | undefined;
    if ((row?.waiting ?? 0) >= expected) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${expected} advisory lock waiters`);
}

async function prepareRunningAnonymize(prefix: string) {
  const admin = await insertTestUser({ is_admin: true });
  const user = await insertTestUser({
    google_user_email: `${prefix}-${crypto.randomUUID()}@example.com`,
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
    .set({ status: UserDeletionStepStatus.Succeeded })
    .where(
      and(
        eq(user_deletion_steps.request_id, result.requestId),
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
        eq(user_deletion_steps.request_id, result.requestId),
        eq(user_deletion_steps.step_key, UserDeletionStepKey.Anonymize)
      )
    );
  return { user, requestId: result.requestId, claimToken };
}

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
