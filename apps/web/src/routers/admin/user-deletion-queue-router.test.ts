import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  admin_action_audit_logs,
  kilocode_users,
  kiloclaw_subscriptions,
  user_deletion_audit_events,
  user_deletion_provider_credentials,
  user_deletion_requests,
  user_deletion_steps,
  type User,
} from '@kilocode/db/schema';
import {
  UserDeletionAuditEventType,
  UserDeletionCloudSubjectResolution,
  UserDeletionProviderScope,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  USER_DELETION_CATALOG_VERSION,
  USER_DELETION_HISTORICAL_MAX_BATCH_SIZE,
  USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH,
  USER_DELETION_ID_ONLY_CATALOG_VERSION,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { catalogForVersion } from '@/lib/user/deletion-queue/deletion-catalog';
import { encryptDeletionCredential } from '@/lib/user/deletion-queue/deletion-crypto';
import { scrubControlPlanePii } from '@/lib/user/deletion-queue/deletion-enqueue';
import type { inferRouterInputs } from '@trpc/server';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import type { adminRouter } from '@/routers/admin-router';
import { adminUserDeletionQueueRouter } from './user-deletion-queue-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ userDeletionQueue: adminUserDeletionQueueRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

type DeletionQueueInputs = inferRouterInputs<typeof adminRouter>['userDeletionQueue'];
type _AssertNoSetPaused = 'setPaused' extends keyof DeletionQueueInputs ? never : true;
const _noSetPaused: _AssertNoSetPaused = true;
void _noSetPaused;

const CATALOG_KEYS = catalogForVersion(USER_DELETION_CATALOG_VERSION).map(entry => entry.stepKey);

describe('adminUserDeletionQueueRouter', () => {
  let admin: User;
  let regularUser: User;
  let targetUser: User;
  let requestIds: string[] = [];
  let historicalUserIds: string[] = [];

  async function historicalUser(id = `oauth/GitHub/CaseSensitive+${crypto.randomUUID()}`) {
    const user = await insertTestUser({
      id,
      google_user_email: `deleted+${id}@deleted.invalid`,
      blocked_reason: 'soft-deleted at 2026-08-26T00:00:00.000Z',
      api_token_pepper: 'historical-api-pepper',
      web_session_pepper: 'historical-web-pepper',
    });
    historicalUserIds.push(user.id);
    return user;
  }

  async function queueState() {
    return {
      requests: await db.select().from(user_deletion_requests).orderBy(user_deletion_requests.id),
      steps: await db.select().from(user_deletion_steps).orderBy(user_deletion_steps.id),
      audits: await db
        .select()
        .from(user_deletion_audit_events)
        .orderBy(user_deletion_audit_events.id),
    };
  }

  beforeAll(async () => {
    const suffix = `${Date.now()}-${crypto.randomUUID()}`;
    admin = await insertTestUser({
      google_user_email: `deletion-queue-admin-${suffix}@example.com`,
      is_admin: true,
    });
    regularUser = await insertTestUser({
      google_user_email: `deletion-queue-regular-${suffix}@example.com`,
    });
    targetUser = await insertTestUser({
      google_user_email: `deletion-queue-target-${suffix}@example.com`,
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (requestIds.length > 0) {
      await db.delete(user_deletion_requests).where(inArray(user_deletion_requests.id, requestIds));
      requestIds = [];
    }
    if (historicalUserIds.length > 0) {
      await db
        .delete(kiloclaw_subscriptions)
        .where(inArray(kiloclaw_subscriptions.user_id, historicalUserIds));
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, historicalUserIds));
      historicalUserIds = [];
    }
  });

  afterAll(async () => {
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [admin.id, regularUser.id, targetUser.id]));
  });

  it('requires admin access', async () => {
    const caller = await createSessionCallerForUser(regularUser.id);
    await expect(
      caller.admin.userDeletionQueue.preview({ entries: [{ email: targetUser.google_user_email }] })
    ).rejects.toThrow('Admin access required');
  });

  it('preview returns normalized targets without provider calls or DB writes', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const [{ count: before }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(user_deletion_requests);
    const caller = await createSessionCallerForUser(admin.id);

    const result = await caller.admin.userDeletionQueue.preview({
      entries: [
        { email: '  Person@Example.com ', pylonTicket: '#99' },
        { email: 'staff@kilocode.ai' },
      ],
    });

    expect(result.rejected).toEqual([]);
    expect(result.accepted.map(entry => entry.email)).toEqual([
      'person@example.com',
      'staff@kilocode.ai',
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    const [{ count: after }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(user_deletion_requests);
    expect(after).toBe(before);
    fetchSpy.mockRestore();
  });

  it('submit creates catalog tasks when intake is enabled', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [result] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email, pylonTicket: '#ticket-1' }],
    });
    expect(result?.status).toBe('enqueued');
    if (result?.status !== 'enqueued') throw new Error('expected enqueued');
    requestIds.push(result.requestId);

    const steps = await db
      .select({ stepKey: user_deletion_steps.step_key })
      .from(user_deletion_steps)
      .where(eq(user_deletion_steps.request_id, result.requestId));
    expect(steps.map(step => step.stepKey).sort()).toEqual([...CATALOG_KEYS].sort());
    expect(steps).toHaveLength(CATALOG_KEYS.length);
    expect(steps.map(step => step.stepKey)).toContain(UserDeletionStepKey.Iterable);
    expect(steps.map(step => step.stepKey)).toContain(UserDeletionStepKey.ApiRequestLogs);
    expect(steps.map(step => step.stepKey)).toContain(UserDeletionStepKey.KfactoryData);
    expect(USER_DELETION_CATALOG_VERSION).toBe(5);
  });

  it('submit records the queued deletion against the target user', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [result] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email }],
    });
    if (result?.status !== 'enqueued') throw new Error('expected enqueued');
    expect(result).toEqual({ status: 'enqueued', requestId: result.requestId });
    requestIds.push(result.requestId);

    const rows = await db
      .select({
        action: admin_action_audit_logs.action,
        outcome: admin_action_audit_logs.outcome,
        actor_id: admin_action_audit_logs.actor_id,
        target_type: admin_action_audit_logs.target_type,
        target_id: admin_action_audit_logs.target_id,
        metadata: admin_action_audit_logs.metadata,
      })
      .from(admin_action_audit_logs)
      .where(sql`${admin_action_audit_logs.metadata}->>'requestId' = ${result.requestId}`);
    expect(rows).toEqual([
      {
        action: 'user_deletion.request.create',
        outcome: 'success',
        actor_id: admin.id,
        target_type: 'user',
        target_id: targetUser.id,
        metadata: { requestId: result.requestId },
      },
    ]);
  });

  it('submit accepts a matching trusted user ID', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [result] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email, trustedUserId: targetUser.id }],
    });
    expect(result?.status).toBe('enqueued');
    if (result?.status === 'enqueued') requestIds.push(result.requestId);
  });

  it('submit rejects a mismatched trusted user ID without creating requests', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [result] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email, trustedUserId: regularUser.id }],
    });
    expect(result).toEqual({ status: 'invalid', code: 'user_hint_mismatch' });
    const rows = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.user_id, targetUser.id));
    expect(rows).toHaveLength(0);
  });

  it('submit rejects a null trusted user ID when the email now has a live user', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [result] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email, trustedUserId: null }],
    });
    expect(result).toEqual({ status: 'invalid', code: 'user_hint_mismatch' });
    const rows = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.user_id, targetUser.id));
    expect(rows).toHaveLength(0);
  });

  it('submit rejects a non-null trusted user ID without an email target', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.userDeletionQueue.submit({
        entries: [{ pylonTicket: '#iss-ticket', trustedUserId: targetUser.id }],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('submit returns already_active for a duplicate target', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const first = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email }],
    });
    expect(first[0]?.status).toBe('enqueued');
    if (first[0]?.status === 'enqueued') requestIds.push(first[0].requestId);

    const second = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email }],
    });
    expect(second[0]).toEqual({
      status: 'already_active',
      requestId: first[0]?.status === 'enqueued' ? first[0].requestId : undefined,
    });
  });

  it('refuses self-deletion without creating a request', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [{ count: before }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(user_deletion_requests);
    const [result] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: admin.google_user_email }],
    });
    expect(result).toEqual({ status: 'refused', code: 'protected_self' });
    const [{ count: after }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(user_deletion_requests);
    expect(after).toBe(before);
  });

  it('completed requests are not searchable by userId while detail by id still works', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [enqueued] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email }],
    });
    expect(enqueued?.status).toBe('enqueued');
    if (enqueued?.status !== 'enqueued') throw new Error('expected enqueued');
    requestIds.push(enqueued.requestId);

    await db.transaction(async tx => {
      await scrubControlPlanePii(tx, enqueued.requestId, UserDeletionRequestStatus.Completed);
    });

    const byUserId = await db
      .select({ id: user_deletion_requests.id })
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.user_id, targetUser.id));
    expect(byUserId).toHaveLength(0);

    const detail = await caller.admin.userDeletionQueue.detail({ requestId: enqueued.requestId });
    expect(detail.request.id).toBe(enqueued.requestId);
    expect(detail.request.status).toBe('completed');
    expect(detail.request.email).toBeNull();
    expect(detail.request.userId).toBeNull();
    expect(detail.tasks).toHaveLength(CATALOG_KEYS.length);

    const listed = await caller.admin.userDeletionQueue.list({
      tab: 'completed',
      searchEmail: targetUser.google_user_email,
    });
    expect(listed.rows.some(row => row.id === enqueued.requestId)).toBe(true);
    const listedRow = listed.rows.find(row => row.id === enqueued.requestId);
    expect(listedRow?.email).toBeNull();
    expect(listedRow?.userId).toBeNull();
  });

  it('projects phase and server unlock state on detail tasks without changing list payloads', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [enqueued] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email }],
    });
    expect(enqueued?.status).toBe('enqueued');
    if (enqueued?.status !== 'enqueued') throw new Error('expected enqueued');
    requestIds.push(enqueued.requestId);

    await db
      .update(user_deletion_requests)
      .set({ status: UserDeletionRequestStatus.InProgress })
      .where(eq(user_deletion_requests.id, enqueued.requestId));
    await db
      .update(user_deletion_steps)
      .set({ status: UserDeletionStepStatus.Succeeded })
      .where(eq(user_deletion_steps.request_id, enqueued.requestId));

    const detail = await caller.admin.userDeletionQueue.detail({ requestId: enqueued.requestId });
    const byKey = new Map(detail.tasks.map(task => [task.stepKey, task]));
    expect(byKey.get(UserDeletionStepKey.Posthog)).toMatchObject({
      phase: 'teardown',
      unlocked: true,
    });
    expect(byKey.get(UserDeletionStepKey.Anonymize)).toMatchObject({
      phase: 'anonymize',
      unlocked: true,
    });
    expect(byKey.get(UserDeletionStepKey.PylonReply)).toMatchObject({
      phase: 'finalize',
      unlocked: false,
    });

    const listed = await caller.admin.userDeletionQueue.list({
      tab: 'in_progress',
      searchEmail: targetUser.google_user_email,
    });
    const listedRequest = listed.rows.find(row => row.id === enqueued.requestId);
    expect(listedRequest).toBeDefined();
    expect(listedRequest?.tasks[0]).not.toHaveProperty('phase');
    expect(listedRequest?.tasks[0]).not.toHaveProperty('unlocked');
  });

  it('does not unlock a legacy v2 catalog step without a materialized row', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [request] = await db
      .insert(user_deletion_requests)
      .values({
        status: UserDeletionRequestStatus.Finalizing,
        catalog_version: 2,
        target_email: `legacy-v2-${crypto.randomUUID()}@example.com`,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
      })
      .returning({ id: user_deletion_requests.id });
    if (!request) throw new Error('expected legacy request');
    requestIds.push(request.id);
    await db.insert(user_deletion_steps).values(
      catalogForVersion(2)
        .filter(entry => entry.stepKey !== UserDeletionStepKey.CompletionEmail)
        .map(entry => ({
          request_id: request.id,
          step_key: entry.stepKey,
          status: UserDeletionStepStatus.Succeeded,
        }))
    );

    const detail = await caller.admin.userDeletionQueue.detail({ requestId: request.id });
    const byKey = new Map(detail.tasks.map(task => [task.stepKey, task]));
    expect(byKey.get(UserDeletionStepKey.CompletionEmail)).toMatchObject({
      status: UserDeletionStepStatus.Pending,
      unlocked: false,
    });
    expect(byKey.get(UserDeletionStepKey.PylonReply)).toMatchObject({
      status: UserDeletionStepStatus.Succeeded,
      unlocked: true,
    });
  });

  it('preview rejects an already queued email and the actor themselves', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [enqueued] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email }],
    });
    if (enqueued?.status === 'enqueued') requestIds.push(enqueued.requestId);

    const result = await caller.admin.userDeletionQueue.preview({
      entries: [{ email: targetUser.google_user_email }, { email: admin.google_user_email }],
    });
    expect(result.accepted).toEqual([]);
    expect(result.rejected.map(entry => entry.code).sort()).toEqual([
      'already_active',
      'protected_self',
    ]);
  });

  it('summary counts queued, needs-attention, and recent completions', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const before = await caller.admin.userDeletionQueue.summary();

    const [enqueued] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email }],
    });
    expect(enqueued?.status).toBe('enqueued');
    if (enqueued?.status !== 'enqueued') throw new Error('expected enqueued');
    requestIds.push(enqueued.requestId);

    const afterQueue = await caller.admin.userDeletionQueue.summary();
    expect(afterQueue.queued).toBe(before.queued + 1);
    expect(afterQueue.needsAttention).toBe(before.needsAttention);

    await db
      .update(user_deletion_requests)
      .set({ preflight_attention_code: 'missing_target_email' })
      .where(eq(user_deletion_requests.id, enqueued.requestId));

    const afterAttention = await caller.admin.userDeletionQueue.summary();
    expect(afterAttention.needsAttention).toBe(before.needsAttention + 1);

    await db.transaction(async tx => {
      await scrubControlPlanePii(tx, enqueued.requestId, UserDeletionRequestStatus.Completed);
    });

    const afterComplete = await caller.admin.userDeletionQueue.summary();
    expect(afterComplete.queued).toBe(before.queued);
    expect(afterComplete.needsAttention).toBe(before.needsAttention);
    expect(afterComplete.completedLast7Days).toBe(before.completedLast7Days + 1);
    expect(afterComplete.completedWindowDays).toBe(7);
  });

  it.each([
    {
      tab: 'needs_attention',
      state: { status: UserDeletionStepStatus.NeedsAttention },
    },
    {
      tab: 'needs_attention',
      state: { status: UserDeletionStepStatus.ManualActionRequired },
    },
    {
      tab: 'rate_limited',
      state: {
        status: UserDeletionStepStatus.Pending,
        rate_limited_since: '2026-01-01T00:00:00.000Z',
      },
    },
    {
      tab: 'rate_limited',
      state: { status: UserDeletionStepStatus.RetryWait, last_error_code: 'rate_limited' },
    },
  ] as const)('ignores legacy CSA for $tab with $state', async ({ tab, state }) => {
    const caller = await createSessionCallerForUser(admin.id);
    const [enqueued] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email }],
    });
    if (enqueued?.status !== 'enqueued') throw new Error('expected enqueued');
    requestIds.push(enqueued.requestId);

    await db.insert(user_deletion_steps).values({
      request_id: enqueued.requestId,
      step_key: UserDeletionStepKey.CsaSupportDb,
      ...state,
    });

    const input = { tab, searchEmail: targetUser.google_user_email };
    expect((await caller.admin.userDeletionQueue.list(input)).rows).toEqual([]);

    await db
      .update(user_deletion_steps)
      .set(state)
      .where(
        and(
          eq(user_deletion_steps.request_id, enqueued.requestId),
          eq(user_deletion_steps.step_key, UserDeletionStepKey.Customerio)
        )
      );

    expect((await caller.admin.userDeletionQueue.list(input)).rows.map(row => row.id)).toEqual([
      enqueued.requestId,
    ]);
  });

  it('does not expose pause on the serialized request or router', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const [enqueued] = await caller.admin.userDeletionQueue.submit({
      entries: [{ email: targetUser.google_user_email }],
    });
    expect(enqueued?.status).toBe('enqueued');
    if (enqueued?.status !== 'enqueued') throw new Error('expected enqueued');
    requestIds.push(enqueued.requestId);

    const detail = await caller.admin.userDeletionQueue.detail({ requestId: enqueued.requestId });
    expect(detail.request).not.toHaveProperty('pausedAt');
  });

  describe('historical users', () => {
    beforeEach(() => {
      jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external request'));
    });

    describe.each(['previewHistoricalUsers', 'submitHistoricalUsers'] as const)('%s', method => {
      it('requires admin access', async () => {
        const caller = await createSessionCallerForUser(regularUser.id);
        await expect(
          caller.admin.userDeletionQueue[method]({ userIds: [targetUser.id] })
        ).rejects.toThrow('Admin access required');
      });

      it('rejects invalid batches before writing any queue records', async () => {
        const user = await historicalUser();
        const caller = await createSessionCallerForUser(admin.id);
        const before = await queueState();
        const invalidIds = [
          '',
          '   ',
          'x'.repeat(USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH + 1),
          '\nuser',
          'user\n',
          'user\r\nother',
          'user\tother',
          'user\u0000other',
          'user\u001fother',
          'user\u007fother',
          'user\u0085other',
          'user\u009fother',
          'user\u2028other',
          'user\u2029other',
        ];
        const invalidBatches = [
          [],
          Array<string>(USER_DELETION_HISTORICAL_MAX_BATCH_SIZE + 1).fill(user.id),
          ...invalidIds.map(id => [user.id, id]),
        ];
        for (const userIds of invalidBatches) {
          await expect(caller.admin.userDeletionQueue[method]({ userIds })).rejects.toMatchObject({
            code: 'BAD_REQUEST',
          });
        }
        expect(await queueState()).toEqual(before);
        expect(fetch).not.toHaveBeenCalled();
      });

      it('rejects caller-supplied admin IDs, catalogues, steps, and execution flags', async () => {
        const user = await historicalUser();
        const caller = await createSessionCallerForUser(admin.id);
        const before = await queueState();
        for (const overrides of [
          { adminUserId: regularUser.id },
          { catalogVersion: 2 },
          { stepKeys: [UserDeletionStepKey.CompletionEmail] },
          { execute: true },
        ]) {
          const input = { userIds: [user.id], ...overrides };
          await expect(caller.admin.userDeletionQueue[method](input)).rejects.toMatchObject({
            code: 'BAD_REQUEST',
          });
        }
        expect(await queueState()).toEqual(before);
      });

      it('accepts IDs at the shared batch and length limits', async () => {
        const modulePath = '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
        const actualConstants =
          jest.requireActual<
            Record<
              | 'USER_DELETION_HISTORICAL_MAX_BATCH_SIZE'
              | 'USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH',
              number
            >
          >(modulePath);
        expect(actualConstants.USER_DELETION_HISTORICAL_MAX_BATCH_SIZE).toBe(100);
        expect(actualConstants.USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH).toBe(1024);

        const caller = await createSessionCallerForUser(admin.id);
        const userId = 'oauth/Provider/'.padEnd(USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH, 'x');
        await expect(
          caller.admin.userDeletionQueue[method]({
            userIds: Array<string>(USER_DELETION_HISTORICAL_MAX_BATCH_SIZE).fill(userId),
          })
        ).resolves.toEqual([{ userId, status: 'refused', code: 'user_not_found' }]);
      });
    });

    it('preview exposes eligible, refused, and terminal existing results without writes or providers', async () => {
      const user = await historicalUser();
      const completedUser = await historicalUser();
      const caller = await createSessionCallerForUser(admin.id);
      const [enqueued] = await caller.admin.userDeletionQueue.submitHistoricalUsers({
        userIds: [completedUser.id],
      });
      if (enqueued?.status !== 'enqueued') throw new Error('expected enqueued');
      requestIds.push(enqueued.requestId);
      await db.transaction(tx =>
        scrubControlPlanePii(tx, enqueued.requestId, UserDeletionRequestStatus.Completed)
      );
      const before = await queueState();

      const result = await caller.admin.userDeletionQueue.previewHistoricalUsers({
        userIds: [user.id, regularUser.id, completedUser.id],
      });
      expect(result).toEqual([
        { userId: user.id, status: 'eligible' },
        { userId: regularUser.id, status: 'refused', code: 'not_canonical_soft_deleted_user' },
        {
          userId: completedUser.id,
          status: 'existing',
          requestId: enqueued.requestId,
          requestStatus: UserDeletionRequestStatus.Completed,
        },
      ]);
      expect(await queueState()).toEqual(before);
      expect(await findUserById(user.id)).toEqual(user);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('submit attributes one V3 user-ID-only request to the authenticated admin without notifications', async () => {
      const user = await historicalUser();
      const caller = await createSessionCallerForUser(admin.id);
      const result = await caller.admin.userDeletionQueue.submitHistoricalUsers({
        userIds: [user.id, ` ${user.id} `, user.id],
      });
      const [enqueued] = result;
      if (enqueued?.status !== 'enqueued') throw new Error('expected enqueued');
      requestIds.push(enqueued.requestId);
      expect(result).toEqual([
        { userId: user.id, status: 'enqueued', requestId: enqueued.requestId },
      ]);

      const requests = await db
        .select()
        .from(user_deletion_requests)
        .where(eq(user_deletion_requests.user_id, user.id));
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        id: enqueued.requestId,
        user_id: user.id,
        target_email: user.google_user_email,
        requested_by_kilo_user_id: admin.id,
        status: UserDeletionRequestStatus.InProgress,
        catalog_version: USER_DELETION_ID_ONLY_CATALOG_VERSION,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
        pylon_ticket_ref: null,
      });
      const steps = await db
        .select()
        .from(user_deletion_steps)
        .where(eq(user_deletion_steps.request_id, enqueued.requestId));
      expect(steps).toHaveLength(6);
      expect(
        steps
          .filter(step => step.status === UserDeletionStepStatus.Pending)
          .map(step => step.step_key)
          .sort()
      ).toEqual(
        [
          UserDeletionStepKey.KiloclawDestroy,
          UserDeletionStepKey.CliV1Blobs,
          UserDeletionStepKey.CliV2Sessions,
          UserDeletionStepKey.UsagePromptPrefixes,
          UserDeletionStepKey.Posthog,
          UserDeletionStepKey.Anonymize,
        ].sort()
      );
      const audits = await db
        .select()
        .from(user_deletion_audit_events)
        .where(eq(user_deletion_audit_events.request_id, enqueued.requestId));
      expect(audits).toEqual([
        expect.objectContaining({
          event_type: UserDeletionAuditEventType.RequestCreated,
          actor_kilo_user_id: admin.id,
          details_json: {
            catalog_version: USER_DELETION_ID_ONLY_CATALOG_VERSION,
            code: 'user_id_only_backfill_2026_08_26',
          },
        }),
      ]);
      expect(await findUserById(user.id)).toEqual(user);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('trims and deduplicates IDs without folding case or removing internal spaces', async () => {
      const user = await historicalUser();
      const differentlyCased = await historicalUser(user.id.toLowerCase());
      const opaqueUser = await historicalUser(`external|Opaque ID:${crypto.randomUUID()}`);
      const caller = await createSessionCallerForUser(admin.id);
      await expect(
        caller.admin.userDeletionQueue.previewHistoricalUsers({
          userIds: [` ${user.id} `, user.id, differentlyCased.id, ` ${opaqueUser.id} `],
        })
      ).resolves.toEqual([
        { userId: user.id, status: 'eligible' },
        { userId: differentlyCased.id, status: 'eligible' },
        { userId: opaqueUser.id, status: 'eligible' },
      ]);
    });

    it('submit revalidates subscriptions added after preview', async () => {
      const user = await historicalUser();
      const caller = await createSessionCallerForUser(admin.id);
      await expect(
        caller.admin.userDeletionQueue.previewHistoricalUsers({ userIds: [user.id] })
      ).resolves.toEqual([{ userId: user.id, status: 'eligible' }]);
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        plan: 'standard',
        status: 'active',
        cancel_at_period_end: true,
      });
      const before = await queueState();
      await expect(
        caller.admin.userDeletionQueue.submitHistoricalUsers({ userIds: [user.id] })
      ).resolves.toEqual([{ userId: user.id, status: 'refused', code: 'live_subscription' }]);
      expect(await queueState()).toEqual(before);
      expect(await findUserById(user.id)).toEqual(user);
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each([{ is_admin: false }, { blocked_reason: 'blocked' }])(
      'refuses an admin revoked after sign-in before any resolver runs: %j',
      async overrides => {
        const user = await historicalUser();
        const caller = await createSessionCallerForUser(admin.id);
        await expect(
          caller.admin.userDeletionQueue.previewHistoricalUsers({ userIds: [user.id] })
        ).resolves.toEqual([{ userId: user.id, status: 'eligible' }]);
        const before = await queueState();
        await db.update(kilocode_users).set(overrides).where(eq(kilocode_users.id, admin.id));
        try {
          // The staff admission re-reads the primary row, so the caller's
          // session row no longer grants access; the resolvers never answer
          // with per-row results.
          for (const method of ['previewHistoricalUsers', 'submitHistoricalUsers'] as const) {
            await expect(
              caller.admin.userDeletionQueue[method]({ userIds: [user.id] })
            ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Admin access required' });
          }
          expect(await queueState()).toEqual(before);
          expect(await findUserById(user.id)).toEqual(user);
          expect(fetch).not.toHaveBeenCalled();
        } finally {
          await db
            .update(kilocode_users)
            .set({ is_admin: admin.is_admin, blocked_reason: admin.blocked_reason })
            .where(eq(kilocode_users.id, admin.id));
        }
      }
    );

    it('submit isolates unexpected failures and preserves partial outcomes without logging errors', async () => {
      const firstUser = await historicalUser();
      const failedUser = await historicalUser();
      const lastUser = await historicalUser();
      const caller = await createSessionCallerForUser(admin.id);
      const transaction = db.transaction.bind(db);
      let invocations = 0;
      const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
        invocations++;
        if (invocations === 1 || invocations === 3) {
          throw new Error('Private database failure details');
        }
        return transaction(...args);
      });
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        const results = await caller.admin.userDeletionQueue.submitHistoricalUsers({
          userIds: [firstUser.id, failedUser.id, regularUser.id, lastUser.id],
        });
        for (const result of results) {
          if (result.status === 'enqueued') requestIds.push(result.requestId);
        }
        expect(invocations).toBe(5);
        expect(results).toEqual([
          { userId: firstUser.id, status: 'enqueued', requestId: expect.any(String) },
          { userId: failedUser.id, status: 'failed' },
          { userId: regularUser.id, status: 'refused', code: 'not_canonical_soft_deleted_user' },
          { userId: lastUser.id, status: 'enqueued', requestId: expect.any(String) },
        ]);
        const requests = await db
          .select({ userId: user_deletion_requests.user_id })
          .from(user_deletion_requests)
          .where(inArray(user_deletion_requests.user_id, historicalUserIds));
        expect(requests.map(request => request.userId).sort()).toEqual(
          [firstUser.id, lastUser.id].sort()
        );
        expect(errorSpy).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        transactionSpy.mockRestore();
      }
    });

    it('submit batches historical users into one transaction and preserves input ordering', async () => {
      const users = await Promise.all(Array.from({ length: 8 }, () => historicalUser()));
      const userIds = users.map(user => user.id);
      const caller = await createSessionCallerForUser(admin.id);
      const transaction = db.transaction.bind(db);
      let transactionCount = 0;
      const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
        transactionCount++;
        return transaction(...args);
      });

      try {
        const results = await caller.admin.userDeletionQueue.submitHistoricalUsers({ userIds });
        expect(transactionCount).toBe(1);
        expect(results).toEqual(
          userIds.map(userId => ({
            userId,
            status: 'enqueued',
            requestId: expect.any(String),
          }))
        );
        for (const result of results) {
          if (result.status === 'enqueued') requestIds.push(result.requestId);
        }
        const requests = await db
          .select({ userId: user_deletion_requests.user_id })
          .from(user_deletion_requests)
          .where(inArray(user_deletion_requests.user_id, userIds));
        expect(requests).toHaveLength(userIds.length);
      } finally {
        transactionSpy.mockRestore();
      }
    });

    it('refuses a case-colliding user ID as active within one batch transaction', async () => {
      const firstUser = await historicalUser(`oauth/GitHub/CaseRace-${crypto.randomUUID()}-Alpha`);
      const secondUser = await historicalUser(firstUser.id.toLowerCase());
      const caller = await createSessionCallerForUser(admin.id);
      const transaction = db.transaction.bind(db);
      let transactionCount = 0;
      const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
        transactionCount++;
        return transaction(...args);
      });

      try {
        const results = await caller.admin.userDeletionQueue.submitHistoricalUsers({
          userIds: [firstUser.id, secondUser.id],
        });
        expect(transactionCount).toBe(1);
        expect(results[0]).toMatchObject({ userId: firstUser.id, status: 'enqueued' });
        if (results[0]?.status !== 'enqueued') return;
        requestIds.push(results[0].requestId);
        expect(results[1]).toEqual({
          userId: secondUser.id,
          status: 'refused',
          code: 'active_deletion_request',
          requestId: results[0].requestId,
        });
      } finally {
        transactionSpy.mockRestore();
      }
    });
  });

  describe('substack credential', () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

    afterEach(async () => {
      await db
        .delete(user_deletion_provider_credentials)
        .where(
          eq(user_deletion_provider_credentials.provider_scope, UserDeletionProviderScope.Substack)
        );
    });

    it('reports the save time and TOTP state after storing and replacing the cookie', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      await caller.admin.userDeletionQueue.replaceSubstackCredential({
        material: 'connect.sid=abc',
        totpSecret: secret,
      });
      await expect(caller.admin.userDeletionQueue.substackCredential()).resolves.toMatchObject({
        configured: true,
        totpConfigured: true,
        savedAt: expect.any(String),
        savedByEmail: admin.google_user_email,
      });

      const credentialViews = await db
        .select()
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.actor_id, admin.id),
            eq(admin_action_audit_logs.action, 'user_deletion.substack_credential.view')
          )
        );
      expect(credentialViews.length).toBeGreaterThan(0);

      const previousSavedAt = '2025-01-01T00:00:00.000Z';
      await db
        .update(user_deletion_provider_credentials)
        .set({ saved_at: previousSavedAt, updated_at: previousSavedAt })
        .where(
          eq(user_deletion_provider_credentials.provider_scope, UserDeletionProviderScope.Substack)
        );

      await caller.admin.userDeletionQueue.replaceSubstackCredential({
        material: 'connect.sid=abc',
        totpSecret: '',
      });
      const meta = await caller.admin.userDeletionQueue.substackCredential();
      expect(meta).toMatchObject({
        configured: true,
        totpConfigured: false,
      });
      expect(Date.parse(meta.savedAt ?? '')).toBeGreaterThan(Date.parse(previousSavedAt));
      expect(meta.savedAt).toBe(meta.updatedAt);
    });

    it('rejects an invalid TOTP secret without echoing it', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const error = await caller.admin.userDeletionQueue
        .replaceSubstackCredential({ material: 'connect.sid=abc', totpSecret: 'super-secret-bad!' })
        .catch(caught => caught);
      expect(error?.code).toBe('BAD_REQUEST');
      expect(String(error?.message)).not.toContain('super-secret-bad');
    });

    it('records a stored-credential test that resolves with an error as a failure, by code', async () => {
      await db.insert(user_deletion_provider_credentials).values({
        provider_scope: UserDeletionProviderScope.Substack,
        encrypted_material: await encryptDeletionCredential('{"cookie":5}'),
      });
      const caller = await createSessionCallerForUser(admin.id);

      const outcome = await caller.admin.userDeletionQueue.testSubstackCredential({});
      expect(outcome.result).toEqual({ status: 'error', errorCode: 'credential_invalid' });

      const rows = await db
        .select({
          outcome: admin_action_audit_logs.outcome,
          target_id: admin_action_audit_logs.target_id,
          message: admin_action_audit_logs.message,
          metadata: admin_action_audit_logs.metadata,
        })
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.actor_id, admin.id),
            eq(admin_action_audit_logs.action, 'user_deletion.substack_credential.test')
          )
        );
      expect(rows).toEqual([
        {
          outcome: 'failure',
          target_id: null,
          message: 'Substack credential test failed',
          metadata: { source: 'stored', errorCode: 'credential_invalid' },
        },
      ]);
    });
  });

  describe('attentionGroups and bulkRetryTasks', () => {
    it('groups active attention tasks by stepKey and errorCode and bulk retries with admin audit', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const regularCaller = await createSessionCallerForUser(regularUser.id);
      await expect(regularCaller.admin.userDeletionQueue.attentionGroups()).rejects.toThrow(
        'Admin access required'
      );
      await expect(
        regularCaller.admin.userDeletionQueue.bulkRetryTasks({
          stepKey: UserDeletionStepKey.Posthog,
          errorCode: 'posthog_verify_timeout',
          reason: 'unauthorized',
        })
      ).rejects.toThrow('Admin access required');

      const [first, second, third] = await caller.admin.userDeletionQueue.submit({
        entries: [
          { email: `bulk-retry-1-${crypto.randomUUID()}@example.com` },
          { email: `bulk-retry-2-${crypto.randomUUID()}@example.com` },
          { email: `bulk-retry-3-${crypto.randomUUID()}@example.com` },
        ],
      });
      if (
        first?.status !== 'enqueued' ||
        second?.status !== 'enqueued' ||
        third?.status !== 'enqueued'
      ) {
        throw new Error('expected enqueued');
      }
      requestIds.push(first.requestId, second.requestId, third.requestId);

      await db
        .update(user_deletion_steps)
        .set({
          status: UserDeletionStepStatus.NeedsAttention,
          last_error_code: 'posthog_verify_timeout',
          progress_json: {
            provider_ref: 'submitted',
            encrypted_resource_ids: 'enc',
            checkpoint_at: '2026-12-22T12:00:00.000Z',
            verify_attempt_count: 3,
          },
        })
        .where(
          and(
            inArray(user_deletion_steps.request_id, [first.requestId, second.requestId]),
            eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
          )
        );
      await db
        .update(user_deletion_steps)
        .set({
          status: UserDeletionStepStatus.NeedsAttention,
          last_error_code: 'posthog_shared_identity',
        })
        .where(
          and(
            eq(user_deletion_steps.request_id, third.requestId),
            eq(user_deletion_steps.step_key, UserDeletionStepKey.Posthog)
          )
        );

      const groupsBefore = await caller.admin.userDeletionQueue.attentionGroups();
      expect(groupsBefore).toEqual(
        expect.arrayContaining([
          { stepKey: UserDeletionStepKey.Posthog, errorCode: 'posthog_verify_timeout', count: 2 },
          { stepKey: UserDeletionStepKey.Posthog, errorCode: 'posthog_shared_identity', count: 1 },
        ])
      );

      const result = await caller.admin.userDeletionQueue.bulkRetryTasks({
        stepKey: UserDeletionStepKey.Posthog,
        errorCode: 'posthog_verify_timeout',
        reason: 'Drain after PostHog weekly-sweep fix deploy',
      });
      expect(result.retriedCount).toBe(2);
      expect(result.remainingCount).toBe(0);
      expect(result.requestIds.sort()).toEqual([first.requestId, second.requestId].sort());

      const groupsAfter = await caller.admin.userDeletionQueue.attentionGroups();
      expect(
        groupsAfter.find(
          group =>
            group.stepKey === UserDeletionStepKey.Posthog &&
            group.errorCode === 'posthog_verify_timeout'
        )
      ).toBeUndefined();
      expect(groupsAfter).toEqual(
        expect.arrayContaining([
          { stepKey: UserDeletionStepKey.Posthog, errorCode: 'posthog_shared_identity', count: 1 },
        ])
      );

      const auditRows = await db
        .select({
          outcome: admin_action_audit_logs.outcome,
          metadata: admin_action_audit_logs.metadata,
        })
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.actor_id, admin.id),
            eq(admin_action_audit_logs.action, 'user_deletion.task.bulk_retry')
          )
        );
      expect(auditRows).toEqual(
        expect.arrayContaining([
          {
            outcome: 'success',
            metadata: {
              stepKey: UserDeletionStepKey.Posthog,
              taskErrorCode: 'posthog_verify_timeout',
              retriedCount: 2,
              remainingCount: 0,
            },
          },
        ])
      );

      await expect(
        caller.admin.userDeletionQueue.bulkRetryTasks({
          stepKey: UserDeletionStepKey.Posthog,
          errorCode: 'sensitive@example.com',
          reason: 'Should reject non-token error codes',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });
});
