import { and, eq } from 'drizzle-orm';
import {
  cliSessions,
  cli_sessions_v2,
  kilocode_users,
  kilo_pass_subscriptions,
  kiloclaw_instances,
  kiloclaw_subscriptions,
  microdollar_usage,
  microdollar_usage_metadata,
  user_auth_provider,
  user_deletion_audit_events,
  user_deletion_requests,
  user_deletion_steps,
  type User,
} from '@kilocode/db/schema';
import {
  KiloPassCadence,
  KiloPassTier,
  UserDeletionAuditEventType as Audit,
  UserDeletionCloudSubjectResolution as Resolution,
  UserDeletionRequestStatus as RequestStatus,
  UserDeletionStepKey as Step,
  UserDeletionStepStatus as StepStatus,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { sendAccountDeletionCompletedEmail } from '@kilocode/web-shared/lib/email';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { USER_DELETION_ID_ONLY_CATALOG_VERSION } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import {
  enqueueHistoricalUserDeletion,
  enqueueHistoricalUserDeletions,
} from '@/lib/user/deletion-queue/deletion-legacy-backfill';
import { retryAttentionTask } from '@/lib/user/deletion-queue/deletion-outcomes';
import { claimNextTaskForRequest } from '@/lib/user/deletion-queue/deletion-task-selector';
import { runClaimedDeletionTask } from '@/lib/user/deletion-queue/deletion-task-runner';
import {
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';

process.env.INTERNAL_API_SECRET = 'backfill-test-secret';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  KILOCLAW_API_URL: 'https://claw.test',
  SESSION_INGEST_WORKER_URL: 'http://127.0.0.1:8821',
}));
jest.mock('@/lib/web-config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/web-config.server'),
  SESSION_SYNC_WORKER_URL: 'http://127.0.0.1:8820',
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens'),
  stsCallerToken: jest.fn(),
}));
beforeEach(() => {
  process.env.USER_DELETION_AUDIT_HMAC_KEY = Buffer.alloc(32, 1).toString('base64');
  process.env.USER_DELETION_ENCRYPTION_KEY = Buffer.alloc(32, 2).toString('base64');
});
jest.mock('@/lib/r2/cli-sessions', () => ({
  deleteBlobs: jest.fn(async () => undefined),
  deleteBlobsBatch: jest.fn(async () => undefined),
  getBlobKey: (sessionId: string, folderName: string, filename: string) =>
    `${folderName}/${sessionId}/${filename}.json`,
}));
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendAccountDeletionCompletedEmail: jest.fn(),
}));
jest.mock('@/lib/bot/state', () => ({
  getBotState: jest.fn(() => ({})),
}));
jest.mock('@/lib/bot-identity', () => ({
  purgeKiloUserLinks: jest.fn(async () => 0),
}));

const code = 'user_id_only_backfill_2026_08_26';
const userIdSteps = [
  Step.KiloclawDestroy,
  Step.CliV1Blobs,
  Step.CliV2Sessions,
  Step.UsagePromptPrefixes,
  Step.Posthog,
  Step.Anonymize,
];
const historicalUser = (id = 'oauth/GitHub/CaseSensitive+42') =>
  insertTestUserAndGoogleAuth({
    id,
    google_user_email: `deleted+${id}@deleted.invalid`,
    blocked_reason: 'soft-deleted at 2026-08-11T23:59:59.999Z',
    api_token_pepper: 'previous-api-pepper',
    web_session_pepper: 'previous-web-pepper',
  });

async function queueState() {
  return {
    requests: await db.select().from(user_deletion_requests),
    steps: await db.select().from(user_deletion_steps),
    audits: await db.select().from(user_deletion_audit_events),
  };
}

describe('historical GDPR user-ID backfill', () => {
  let admin: User;
  let user: User;
  const enqueue = (overrides: Partial<Parameters<typeof enqueueHistoricalUserDeletion>[0]> = {}) =>
    enqueueHistoricalUserDeletion({
      userId: user.id,
      adminUserId: admin.id,
      execute: true,
      ...overrides,
    });

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      POSTHOG_PERSONAL_API_KEY: 'backfill-test-posthog-key',
      POSTHOG_ENVIRONMENT_ID: 'backfill-test',
      POSTHOG_HOST: 'https://posthog.test',
    });
    jest.mocked(stsCallerToken).mockReset().mockResolvedValue('backfill-token');
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external request'));
    await cleanupDbForTest();
    admin = await insertTestUser({ is_admin: true });
    user = await historicalUser();
  });
  afterEach(() => jest.restoreAllMocks());

  it('validates by default without writing queue records or changing the user', async () => {
    await expect(
      enqueueHistoricalUserDeletion({ userId: user.id, adminUserId: admin.id })
    ).resolves.toEqual({ status: 'eligible' });
    expect(await queueState()).toEqual({ requests: [], steps: [], audits: [] });
    expect(await findUserById(user.id)).toEqual(user);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['2026-08-12T00:00:00.000Z', '2026-08-26T00:00:00.000Z'])(
    'accepts soft-deleted users without a date cutoff: %s',
    async timestamp => {
      await db
        .update(kilocode_users)
        .set({ blocked_reason: `soft-deleted at ${timestamp}` })
        .where(eq(kilocode_users.id, user.id));
      const before = await findUserById(user.id);
      expect(await enqueue({ execute: false })).toEqual({ status: 'eligible' });
      expect(await queueState()).toEqual({ requests: [], steps: [], audits: [] });
      expect(await enqueue()).toMatchObject({ status: 'enqueued' });
      expect(await findUserById(user.id)).toEqual(before);
    }
  );

  it.each<[Partial<User>, string]>([
    [{ blocked_reason: null }, 'not_canonical_soft_deleted_user'],
    [{ google_user_email: 'current@example.com' }, 'not_canonical_soft_deleted_user'],
    [{ blocked_reason: 'manual block' }, 'not_canonical_soft_deleted_user'],
    [{ blocked_reason: 'soft-deleted at invalid' }, 'invalid_deletion_timestamp'],
    [{ blocked_reason: 'soft-deleted at 2026-08-11' }, 'invalid_deletion_timestamp'],
    [{ is_bot: true }, 'protected_bot'],
  ])('refuses unsafe historical identity %j', async (overrides, refusalCode) => {
    await db.update(kilocode_users).set(overrides).where(eq(kilocode_users.id, user.id));
    const before = await findUserById(user.id);
    expect(await enqueue()).toEqual({ status: 'refused', code: refusalCode });
    expect(await queueState()).toEqual({ requests: [], steps: [], audits: [] });
    expect(await findUserById(user.id)).toEqual(before);
  });

  it.each([
    { is_admin: false },
    { blocked_reason: 'blocked' },
    { blocked_at: '2026-01-15T12:00:00.000Z' },
  ])('requires an active administrator: %j', async overrides => {
    await db.update(kilocode_users).set(overrides).where(eq(kilocode_users.id, admin.id));
    expect(await enqueue()).toEqual({ status: 'refused', code: 'active_admin_required' });
    expect(await queueState()).toEqual({ requests: [], steps: [], audits: [] });
  });

  it('refuses missing users and missing administrators', async () => {
    expect(await enqueue({ userId: 'missing' })).toEqual({
      status: 'refused',
      code: 'user_not_found',
    });
    expect(await enqueue({ adminUserId: 'missing' })).toEqual({
      status: 'refused',
      code: 'active_admin_required',
    });
    expect(await queueState()).toEqual({ requests: [], steps: [], audits: [] });
  });

  it.each(['pass', 'active', 'past_due', 'unpaid', 'trialing'] as const)(
    'refuses live %s subscriptions in both modes',
    async status => {
      if (status === 'pass') {
        await db.insert(kilo_pass_subscriptions).values({
          kilo_user_id: user.id,
          provider_subscription_id: 'sub_backfill',
          stripe_subscription_id: 'sub_backfill',
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          cancel_at_period_end: false,
        });
      } else {
        await db
          .insert(kiloclaw_subscriptions)
          .values({ user_id: user.id, plan: 'standard', status, cancel_at_period_end: true });
      }
      for (const execute of [false, true]) {
        expect(await enqueue({ execute })).toEqual({
          status: 'refused',
          code: 'live_subscription',
        });
      }
      expect(await queueState()).toEqual({ requests: [], steps: [], audits: [] });
      expect(await findUserById(user.id)).toEqual(user);
    }
  );

  it.each(['user', 'email'])('refuses a conflicting active request matched by %s', async match => {
    const [active] = await db
      .insert(user_deletion_requests)
      .values({
        user_id: match === 'user' ? user.id : null,
        target_email: user.google_user_email,
        target_email_hmac: await hmacDeletionEmail(
          match === 'email' ? user.google_user_email.toLowerCase() : 'original@example.com'
        ),
        cloud_subject_resolution:
          match === 'user' ? Resolution.CurrentUser : Resolution.AuthoritativeAbsence,
      })
      .returning();
    expect(await enqueue()).toEqual({
      status: 'refused',
      code: 'active_deletion_request',
      requestId: active.id,
    });
    expect(await queueState()).toEqual({ requests: [active], steps: [], audits: [] });
  });

  it('batches historical enqueue into one transaction with duplicate and case-collision precedence', async () => {
    const upper = await historicalUser(`oauth/GitHub/CaseRace-${crypto.randomUUID()}-Alpha`);
    const lower = await historicalUser(upper.id.toLowerCase());
    const missingId = `missing-${crypto.randomUUID()}`;
    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      transactionCount++;
      return transaction(...args);
    });

    try {
      const results = await enqueueHistoricalUserDeletions({
        userIds: [upper.id, upper.id, lower.id, missingId],
        adminUserId: admin.id,
        execute: true,
      });
      expect(transactionCount).toBe(1);
      if (results[0]?.status !== 'enqueued') throw new Error('expected enqueued');
      expect(results).toEqual([
        { status: 'enqueued', requestId: results[0].requestId },
        {
          status: 'existing',
          requestId: results[0].requestId,
          requestStatus: RequestStatus.InProgress,
        },
        {
          status: 'refused',
          code: 'active_deletion_request',
          requestId: results[0].requestId,
        },
        { status: 'refused', code: 'user_not_found' },
      ]);
      const state = await queueState();
      expect(state.requests).toHaveLength(1);
      expect(state.steps).toHaveLength(6);
      expect(state.audits).toHaveLength(1);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('fails fast without per-user fallback when the HMAC secret cannot be read', async () => {
    const read = jest.fn(async () => {
      throw new Error('secret unavailable');
    });
    installServerSecretRead(read);
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      await expect(
        enqueueHistoricalUserDeletions({
          userIds: [user.id, admin.id],
          adminUserId: admin.id,
          execute: true,
        })
      ).rejects.toThrow('USER_DELETION_AUDIT_HMAC_KEY is not configured');
      expect(read).toHaveBeenCalledTimes(1);
      expect(transactionSpy).not.toHaveBeenCalled();
      expect(await queueState()).toEqual({ requests: [], steps: [], audits: [] });
    } finally {
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });

  it('bounds fallback concurrency, reuses the HMAC key, and preserves input order after a batch failure', async () => {
    const userIds = await Promise.all(
      Array.from({ length: 8 }, async (_, index) => {
        const created = await historicalUser(`oauth/Concurrent/${crypto.randomUUID()}-${index}`);
        return created.id;
      })
    );
    const read = jest.fn(async (_name: string, envValue: string) => envValue);
    installServerSecretRead(read);
    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      transactionCount++;
      if (transactionCount === 1) throw new Error('batch transaction failed');
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>(resolve => setTimeout(resolve, 20));
      try {
        return await transaction(...args);
      } finally {
        inFlight--;
      }
    });

    try {
      const results = await enqueueHistoricalUserDeletions({
        userIds,
        adminUserId: admin.id,
        execute: true,
      });
      expect(transactionCount).toBe(userIds.length + 1);
      expect(maxInFlight).toBe(5);
      expect(read).toHaveBeenCalledTimes(1);
      expect(results).toEqual(
        userIds.map(() => ({ status: 'enqueued', requestId: expect.any(String) }))
      );
      const state = await queueState();
      expect(state.requests).toHaveLength(userIds.length);
      expect(state.steps).toHaveLength(userIds.length * userIdSteps.length);
      expect(state.audits).toHaveLength(userIds.length);
      const requestsByUserId = new Map(
        state.requests.map(request => [request.user_id, request.id])
      );
      expect(results.map(result => (result.status === 'enqueued' ? result.requestId : ''))).toEqual(
        userIds.map(userId => requestsByUserId.get(userId))
      );
    } finally {
      transactionSpy.mockRestore();
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });

  it('bootstraps exactly once across concurrent and repeated imports without reblocking the user', async () => {
    const results = await Promise.all([enqueue(), enqueue()]);
    expect(results.map(result => result.status).sort()).toEqual(['enqueued', 'existing']);
    const state = await queueState();
    expect(state.requests).toHaveLength(1);
    const [request] = state.requests;
    for (const result of results) expect(result).toMatchObject({ requestId: request.id });
    expect(request).toMatchObject({
      user_id: user.id,
      target_email: user.google_user_email,
      status: RequestStatus.InProgress,
      catalog_version: USER_DELETION_ID_ONLY_CATALOG_VERSION,
      cloud_subject_resolution: Resolution.CurrentUser,
      requested_by_kilo_user_id: admin.id,
      pylon_ticket_ref: null,
    });
    expect(state.steps).toHaveLength(6);
    const pending = state.steps.filter(step => step.status === StepStatus.Pending);
    expect(pending.map(step => step.step_key).sort()).toEqual([...userIdSteps].sort());
    expect(state.audits).toEqual([
      expect.objectContaining({
        event_type: Audit.RequestCreated,
        actor_kilo_user_id: admin.id,
        details_json: { catalog_version: USER_DELETION_ID_ONLY_CATALOG_VERSION, code },
      }),
    ]);
    expect(await enqueue()).toEqual({
      status: 'existing',
      requestId: request.id,
      requestStatus: RequestStatus.InProgress,
    });
    expect(await queueState()).toEqual(state);
    expect(await findUserById(user.id)).toEqual(user);
  });

  it.each(['matched', 'absent'] as const)(
    'runs all six real tasks with %s PostHog identity without notifications and retains an exact, case-sensitive completion receipt',
    async posthogMatch => {
      const isNotApplicable = (stepKey: Step) =>
        stepKey === Step.UsagePromptPrefixes ||
        (stepKey === Step.Posthog && posthogMatch === 'absent');
      await db.insert(user_deletion_requests).values({
        status: RequestStatus.Completed,
        completed_at: new Date().toISOString(),
        target_email_hmac: await hmacDeletionEmail(user.google_user_email.toLowerCase()),
        cloud_subject_resolution: Resolution.AuthoritativeAbsence,
        catalog_version: 1,
      });
      await db.insert(kiloclaw_instances).values({ user_id: user.id, sandbox_id: 'backfill-test' });
      await db.insert(cliSessions).values({
        kilo_user_id: user.id,
        title: 'Historical session',
        created_on_platform: 'cli',
        api_conversation_history_blob_url: 'sessions/test/api_conversation_history.json',
      });
      const sessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
      await db
        .insert(cli_sessions_v2)
        .values({ session_id: sessionId, kilo_user_id: user.id, created_on_platform: 'cli' });
      const [usage] = await db
        .insert(microdollar_usage)
        .values({
          kilo_user_id: user.id,
          cost: 17,
          input_tokens: 1,
          output_tokens: 1,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
        })
        .returning();
      await db.insert(microdollar_usage_metadata).values({
        id: usage.id,
        session_id: 'backfill-session',
      });
      jest.spyOn(KiloClawInternalClient.prototype, 'destroy').mockResolvedValue({ ok: true });
      const posthogBase = 'https://posthog.test/api/environments/backfill-test';
      const posthogLookupUrl = `${posthogBase}/persons/?distinct_id=${encodeURIComponent(user.id)}`;
      const posthogStatusUrl = `${posthogBase}/persons/deletion_status/?person_uuid=posthog-person&status=all`;
      jest.mocked(fetch).mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === `http://127.0.0.1:8820/internal/users/${encodeURIComponent(user.id)}/erase`) {
          expect(method).toBe('POST');
          expect(init?.body).toBeUndefined();
          return new Response(null, { status: 202 });
        }
        if (url === 'http://127.0.0.1:8821/internal/account-erasure/delete-leaf') {
          expect(method).toBe('POST');
          const body = JSON.parse(String(init?.body)) as { sessionId: string };
          expect(body.sessionId).toBe(sessionId);
          await db
            .delete(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.kilo_user_id, user.id),
                eq(cli_sessions_v2.session_id, body.sessionId)
              )
            );
          return new Response(null, { status: 204 });
        }
        if (url === posthogLookupUrl) {
          expect(method).toBe('GET');
          return Response.json({
            results:
              posthogMatch === 'matched'
                ? [
                    {
                      uuid: 'posthog-person',
                      distinct_ids: [user.id],
                      properties: { email: 'former@example.com' },
                    },
                  ]
                : [],
          });
        }
        if (posthogMatch === 'matched') {
          if (url === `${posthogBase}/persons/bulk_delete/`) {
            expect(method).toBe('POST');
            expect(JSON.parse(String(init?.body))).toEqual({
              ids: ['posthog-person'],
              delete_events: true,
              delete_recordings: true,
              keep_person: false,
            });
            return Response.json(
              {
                id: 'posthog-backfill-deletion',
                persons_found: 1,
                persons_deleted: 1,
                events_queued_for_deletion: true,
                recordings_queued_for_deletion: true,
                deletion_errors: [],
              },
              { status: 202 }
            );
          }
          if (url === `${posthogBase}/persons/posthog-person/`) {
            expect(method).toBe('GET');
            return new Response(null, { status: 404 });
          }
          if (url === posthogStatusUrl) {
            expect(method).toBe('GET');
            const completedAt = new Date().toISOString();
            return Response.json({
              results: [
                {
                  person_uuid: 'posthog-person',
                  status: 'completed',
                  created_at: completedAt,
                  delete_verified_at: completedAt,
                },
              ],
            });
          }
        }
        throw new Error('Unexpected external request');
      });
      const result = await enqueue();
      if (result.status !== 'enqueued') throw new Error(`Expected enqueued, got ${result.status}`);
      const requestId = result.requestId;
      expect(
        await retryAttentionTask({
          requestId,
          stepKey: Step.Customerio,
          actorKiloUserId: admin.id,
          reason: 'retry excluded task',
        })
      ).toBe(false);
      const claimOptions = { requestId, remainingMs: 60_000, leaseMs: 60_000 };
      expect(
        await claimNextTaskForRequest({
          ...claimOptions,
          excludeStepKeys: userIdSteps.slice(0, -1),
        })
      ).toBeNull();
      for (const stepKey of userIdSteps) {
        if (stepKey === Step.Posthog) {
          const pendingState = await queueState();
          expect(pendingState.requests.find(request => request.id === requestId)).toMatchObject({
            status: RequestStatus.InProgress,
            anonymized_at: null,
          });
          expect(
            pendingState.steps
              .filter(step => step.status === StepStatus.Pending)
              .map(step => step.step_key)
              .sort()
          ).toEqual([Step.Posthog, Step.Anonymize].sort());
          expect(
            await claimNextTaskForRequest({ ...claimOptions, excludeStepKeys: [Step.Posthog] })
          ).toBeNull();
        }
        const claim = await claimNextTaskForRequest(claimOptions);
        expect(claim?.step.step_key).toBe(stepKey);
        if (!claim) throw new Error('Expected a claimed task');
        const outcome = await runClaimedDeletionTask({
          stepId: claim.step.id,
          claimToken: claim.claimToken,
          deadlineAt: Date.now() + 60_000,
        });
        expect(outcome).toMatchObject({
          kind: 'applied',
          effectiveOutcome: {
            kind: isNotApplicable(stepKey) ? 'not_applicable' : 'succeeded',
          },
        });
      }
      const state = await queueState();
      const receipt = state.requests.find(request => request.id === requestId);
      expect(receipt).toMatchObject({
        status: RequestStatus.Completed,
        catalog_version: USER_DELETION_ID_ONLY_CATALOG_VERSION,
        user_id: null,
        target_email: null,
        anonymized_at: expect.any(String),
        completed_at: expect.any(String),
      });
      const statuses = new Map(state.steps.map(step => [step.step_key, step.status]));
      expect([...statuses.keys()].sort()).toEqual([...userIdSteps].sort());
      for (const stepKey of userIdSteps) {
        expect(statuses.get(stepKey)).toBe(
          isNotApplicable(stepKey) ? StepStatus.NotApplicable : StepStatus.Succeeded
        );
      }
      expect(await db.select().from(cliSessions)).toEqual([]);
      expect(await db.select().from(cli_sessions_v2)).toEqual([]);
      expect(await db.select().from(user_auth_provider)).toEqual([]);
      const [instance] = await db.select().from(kiloclaw_instances);
      expect(instance).toMatchObject({ user_id: user.id, destroyed_at: expect.any(String) });
      const [metadata] = await db
        .select({
          id: microdollar_usage_metadata.id,
          session_id: microdollar_usage_metadata.session_id,
        })
        .from(microdollar_usage_metadata);
      expect(metadata).toEqual({ id: usage.id, session_id: 'backfill-session' });
      expect(await db.select().from(microdollar_usage)).toEqual([usage]);
      expect(await findUserById(user.id)).toMatchObject({
        blocked_reason: user.blocked_reason,
        google_user_name: 'Deleted User',
        stripe_customer_id: user.stripe_customer_id,
      });
      expect(sendAccountDeletionCompletedEmail).not.toHaveBeenCalled();
      expect(jest.mocked(fetch).mock.calls.map(([input]) => String(input))).toEqual([
        `http://127.0.0.1:8820/internal/users/${encodeURIComponent(user.id)}/erase`,
        'http://127.0.0.1:8821/internal/account-erasure/delete-leaf',
        posthogLookupUrl,
        ...(posthogMatch === 'matched'
          ? [
              `${posthogBase}/persons/bulk_delete/`,
              `${posthogBase}/persons/posthog-person/`,
              posthogStatusUrl,
            ]
          : []),
        'http://127.0.0.1:8821/internal/device-session/revoke',
      ]);
      const existing = { status: 'existing', requestId, requestStatus: RequestStatus.Completed };
      expect(await enqueue()).toEqual(existing);
      expect(await queueState()).toEqual(state);
      const differentlyCased = await historicalUser(user.id.toLowerCase());
      expect(await enqueue({ userId: differentlyCased.id })).toMatchObject({ status: 'enqueued' });
      const [other] = await db
        .select()
        .from(user_deletion_requests)
        .where(eq(user_deletion_requests.user_id, differentlyCased.id));
      expect(other.target_email_hmac).toBe(receipt?.target_email_hmac);
      expect(other.cloud_subject_proof_ref).not.toBe(receipt?.cloud_subject_proof_ref);
      expect(await enqueue()).toEqual(existing);
    }
  );
});
