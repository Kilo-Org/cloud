jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/config.server'
  );
  return {
    ...actual,
    // Read at each use, so a production test can pin the canonical receiver origin.
    get SESSION_INGEST_WORKER_URL() {
      return process.env.SESSION_INGEST_WORKER_URL_FOR_TEST ?? 'https://test-ingest.example.com';
    },
  };
});

jest.mock('@/lib/web-config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/web-config.server'),
  // The erase route admits only STS, so a local test run targets the loopback Worker the
  // development token goes to; a production test names the canonical origin it pins.
  get SESSION_SYNC_WORKER_URL() {
    return process.env.SESSION_SYNC_WORKER_URL_FOR_TEST ?? 'http://127.0.0.1:8820';
  },
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens'),
  stsCallerToken: jest.fn(),
}));

import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { SESSION_INGEST_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { and, eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import {
  cli_session_retirements,
  cli_sessions_v2,
  shared_cloud_agent_sessions,
  user_deletion_requests,
  user_deletion_steps,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  USER_DELETION_MAX_ORDINARY_ATTEMPTS,
  USER_DELETION_RESOURCE_BATCH_SIZE,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import { runClaimedDeletionTask } from '@/lib/user/deletion-queue/deletion-task-runner';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleCliV2Sessions } from '@/lib/user/deletion-queue/handlers/cli-v2';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const INGEST_BASE = 'https://test-ingest.example.com/api/session/';
const SYNC_PRODUCTION_ORIGIN = 'https://session-sync.kiloapps.io';
const syncBase = () =>
  `${process.env.SESSION_SYNC_WORKER_URL_FOR_TEST ?? 'http://127.0.0.1:8820'}/internal/users/`;
const SYNC_ERASURE_PROGRESS = { provider_ref: 'session-sync:accepted' };
const boundedTokenFlag = 'BOUNDED_INTERNAL_SERVICE_TOKENS_ENABLED';
const originalBoundedTokenFlag = process.env[boundedTokenFlag];

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'session-sync-test-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('handleCliV2Sessions', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      SESSION_SYNC_WORKER_URL_FOR_TEST: undefined,
    });
    // Every run mints; a test asserting a refusal resets this itself.
    jest.mocked(stsCallerToken).mockReset().mockResolvedValue('session-sync-token');
    mockDeletionFetch();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalBoundedTokenFlag === undefined) {
      delete process.env[boundedTokenFlag];
    } else {
      process.env[boundedTokenFlag] = originalBoundedTokenFlag;
    }
  });

  it.each(['empty', 'mint-failed', 'authorized'] as const)(
    'handles %s in workload-only leaf erasure',
    async scenario => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        SESSION_INGEST_ACCOUNT_ERASURE_SENDER_AUTH: 'sts',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        SESSION_INGEST_WORKER_URL_FOR_TEST: SESSION_INGEST_PRODUCTION_ORIGIN,
        SESSION_SYNC_WORKER_URL_FOR_TEST: SYNC_PRODUCTION_ORIGIN,
      });
      const fixtureBearer = 'synthetic-workload-assertion';
      const mint = jest.mocked(stsCallerToken).mockReset();
      if (scenario === 'mint-failed') {
        // The erase call mints first; the leaf credential is the one that fails.
        mint
          .mockResolvedValueOnce('session-sync-token')
          .mockRejectedValueOnce(new Error('FixtureMintFailure'));
      } else {
        mint.mockResolvedValue(fixtureBearer);
      }
      const user = await insertTestUser();
      const sessionId = newSessionId('scoped-delete');
      if (scenario !== 'empty') await insertSession(user.id, sessionId);
      const [request] = await db
        .insert(user_deletion_requests)
        .values({
          user_id: user.id,
          target_email: user.google_user_email,
          status: UserDeletionRequestStatus.InProgress,
          cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
        })
        .returning();
      if (!request) throw new Error('expected a persisted test erasure request');
      const context = {
        ...handlerContext(),
        requestId: request.id,
        claimToken: crypto.randomUUID(),
      };
      const fetchSpy = mockDeletionFetch(async () => {
        await deleteSessionRow(user.id, sessionId);
        return new Response(JSON.stringify({ cleanup: 'done' }), { status: 404 });
      });

      const outcome = await handleCliV2Sessions({ request, step: runningStep(), context });
      const syncUrl = `${syncBase()}${encodeURIComponent(user.id)}/erase`;
      expect(fetchSpy).toHaveBeenCalledWith(syncUrl, expect.objectContaining({ method: 'POST' }));
      if (scenario === 'empty') {
        expect(outcome).toEqual({ kind: 'succeeded', progress: SYNC_ERASURE_PROGRESS });
        expect(mint).toHaveBeenCalledTimes(1);
        expect(mint).toHaveBeenCalledWith('production', {
          audience: 'session-sync',
          scope: 'session-sync:internal.call',
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        return;
      }
      if (scenario === 'mint-failed') {
        expect(outcome).toEqual({
          kind: 'retry',
          errorCode: 'session_erasure_credential_unavailable',
          progress: SYNC_ERASURE_PROGRESS,
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(await remainingSessionIds(user.id)).toEqual([sessionId]);
        return;
      }
      expect(outcome).toEqual({
        kind: 'succeeded',
        progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
      });
      expect(mint).toHaveBeenCalledWith('production', {
        audience: 'session-ingest',
        scope: 'session-ingest:account-erasure.delete-leaf',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy).toHaveBeenCalledWith(
        `${SESSION_INGEST_PRODUCTION_ORIGIN}/internal/account-erasure/delete-leaf`,
        expect.objectContaining({
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${fixtureBearer}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            requestId: context.requestId,
            claimToken: context.claimToken,
            sessionId,
          }),
        })
      );
    }
  );

  it.each([undefined, 'legacy'] as const)(
    'pins leaf erasure to STS in confirmed production when the switch is %s',
    async mode => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        SESSION_SYNC_WORKER_URL_FOR_TEST: SYNC_PRODUCTION_ORIGIN,
      };
      delete env.SESSION_INGEST_ACCOUNT_ERASURE_SENDER_AUTH;
      if (mode !== undefined) env.SESSION_INGEST_ACCOUNT_ERASURE_SENDER_AUTH = mode;
      env.SESSION_INGEST_WORKER_URL_FOR_TEST = SESSION_INGEST_PRODUCTION_ORIGIN;
      jest.replaceProperty(process, 'env', env);
      const user = await insertTestUser();
      const sessionId = newSessionId(`pinned-${mode ?? 'unset'}`);
      await insertSession(user.id, sessionId);
      const fixtureBearer = `synthetic-workload-assertion-${mode ?? 'unset'}`;
      const mint = jest.mocked(stsCallerToken).mockReset();
      mint.mockResolvedValue(fixtureBearer);
      mockDeletionFetch(async () => {
        await deleteSessionRow(user.id, sessionId);
        return new Response(JSON.stringify({ cleanup: 'done' }), { status: 404 });
      });

      await expect(
        handleCliV2Sessions({
          request: { user_id: user.id } as UserDeletionRequest,
          step: runningStep(),
          context: handlerContext(),
        })
      ).resolves.toEqual({
        kind: 'succeeded',
        progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
      });
      expect(mint).toHaveBeenCalledWith('production', {
        audience: 'session-ingest',
        scope: 'session-ingest:account-erasure.delete-leaf',
      });
    }
  );

  it('normalizes a trailing slash on the production ingest origin', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SESSION_INGEST_ACCOUNT_ERASURE_SENDER_AUTH: 'sts',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      // The sender accepts the origin with a trailing slash; the request must not become `//`.
      SESSION_INGEST_WORKER_URL_FOR_TEST: `${SESSION_INGEST_PRODUCTION_ORIGIN}/`,
      SESSION_SYNC_WORKER_URL_FOR_TEST: SYNC_PRODUCTION_ORIGIN,
    });
    const user = await insertTestUser();
    const sessionId = newSessionId('trailing-slash');
    await insertSession(user.id, sessionId);
    const mint = jest.mocked(stsCallerToken).mockReset();
    mint.mockResolvedValue('synthetic-workload-assertion');
    const fetchSpy = mockDeletionFetch(async () => {
      await deleteSessionRow(user.id, sessionId);
      return new Response(JSON.stringify({ cleanup: 'done' }), { status: 404 });
    });

    await expect(
      handleCliV2Sessions({
        request: { user_id: user.id } as UserDeletionRequest,
        step: runningStep(),
        context: handlerContext(),
      })
    ).resolves.toEqual({
      kind: 'succeeded',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      `${SESSION_INGEST_PRODUCTION_ORIGIN}/internal/account-erasure/delete-leaf`,
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('refuses a non-canonical ingest origin in confirmed production', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SESSION_INGEST_ACCOUNT_ERASURE_SENDER_AUTH: 'sts',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      SESSION_INGEST_WORKER_URL_FOR_TEST: 'https://untrusted-ingest.example.com',
      SESSION_SYNC_WORKER_URL_FOR_TEST: SYNC_PRODUCTION_ORIGIN,
    });
    const user = await insertTestUser();
    const sessionId = newSessionId('untrusted-origin');
    await insertSession(user.id, sessionId);
    const mint = jest.mocked(stsCallerToken).mockReset();
    const fetchSpy = mockDeletionFetch();

    await expect(
      handleCliV2Sessions({
        request: { user_id: user.id } as UserDeletionRequest,
        step: runningStep(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(mint).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe.each([
    { name: 'disabled', enabled: false },
    { name: 'enabled', enabled: true },
  ])('bounded deletion assertions when issuance is $name', ({ enabled }) => {
    beforeEach(() => {
      if (enabled) {
        process.env[boundedTokenFlag] = 'true';
      } else {
        delete process.env[boundedTokenFlag];
      }
    });

    it('signs a leaf DELETE and preserves confirmed 404 cleanup semantics', async () => {
      const user = await insertTestUser();
      const sessionId = newSessionId('cleanup404');
      await insertSession(user.id, sessionId);
      const fetchSpy = mockDeletionFetch(async (_input, init) => {
        await deleteSessionRow(user.id, sessionId);
        const authorization = new Headers(init?.headers).get('authorization');
        expect(authorization).toMatch(/^Bearer .+$/);
        if (!authorization) throw new Error('expected authorization header');
        const token = authorization.slice('Bearer '.length);
        const claims = jwt.verify(token, getEnvVariable('NEXTAUTH_SECRET'), {
          algorithms: ['HS256'],
        });
        if (typeof claims === 'string') throw new Error('expected JWT claims');

        expect(claims).toMatchObject({
          aud: 'session-ingest:user-deletion',
          kiloUserId: user.id,
        });
        expect(claims.exp! - claims.iat!).toBe(5 * 60);
        expect(claims.organizationId).toBeUndefined();
        expect(claims.apiTokenPepper).toBeUndefined();
        expect(claims.env).toBeUndefined();
        if (enabled) {
          expect(claims).toMatchObject({
            tokenPurpose: 'internal-service',
            credentialExchange: false,
          });
        } else {
          expect(claims.tokenPurpose).toBeUndefined();
          expect(claims.credentialExchange).toBeUndefined();
        }
        return new Response(JSON.stringify({ cleanup: 'done' }), { status: 404 });
      });

      await expect(
        handleCliV2Sessions({
          request: { user_id: user.id } as UserDeletionRequest,
          step: runningStep(),
          context: handlerContext(),
        })
      ).resolves.toEqual({
        kind: 'succeeded',
        progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
      });

      expect(fetchSpy).toHaveBeenCalledWith(
        `${INGEST_BASE}${encodeURIComponent(sessionId)}`,
        expect.objectContaining({ method: 'DELETE' })
      );
      expect(await remainingSessionIds(user.id)).toEqual([]);
    });
  });

  it('requests erasure when the user has no CLI v2 sessions', async () => {
    const mint = jest
      .mocked(stsCallerToken)
      .mockReset()
      .mockResolvedValueOnce('session-sync-token');
    const user = await insertTestUser({ id: `oauth/sync-${crypto.randomUUID()}` });
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: SYNC_ERASURE_PROGRESS });
    expect(fetchSpy).toHaveBeenCalledWith(
      `${syncBase()}${encodeURIComponent(user.id)}/erase`,
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer session-sync-token' },
        signal: expect.any(AbortSignal),
      })
    );
    expect(mint).toHaveBeenCalledWith('development', {
      audience: 'session-sync',
      scope: 'session-sync:internal.call',
    });
  });

  it('deletes a parent after its children across batches in one claim', async () => {
    const user = await insertTestUser();
    const parentId = newSessionId('parent');
    const childA = newSessionId('childa');
    const childB = newSessionId('childb');
    await insertSession(user.id, parentId);
    await insertSession(user.id, childA, parentId);
    await insertSession(user.id, childB, parentId);

    const deleted = mockIngestDelete(user.id);

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 3 },
    });
    expect(deleted.sort()).toEqual([childA, childB, parentId].sort());
    expect(await remainingSessionIds(user.id)).toEqual([]);
  });

  it('waits for only the deleted account’s storage cleanup even when no session rows remain', async () => {
    const user = await insertTestUser({
      blocked_at: new Date().toISOString(),
      blocked_reason: 'deletion in progress',
    });
    const other = await insertTestUser();
    const id = newSessionId('pending');
    await db.insert(cli_session_retirements).values(
      [user, other].map(owner => ({
        kilo_user_id: owner.id,
        session_id: id,
        erase_root_session_id: id,
        erase_after: new Date().toISOString(),
      }))
    );
    const run = () =>
      handleCliV2Sessions({
        request: { user_id: user.id } as UserDeletionRequest,
        step: runningStep(SYNC_ERASURE_PROGRESS),
        context: handlerContext(),
      });
    await expect(run()).resolves.toEqual({ kind: 'continue', progress: SYNC_ERASURE_PROGRESS });
    await db
      .update(cli_session_retirements)
      .set({ erase_after: null })
      .where(eq(cli_session_retirements.kilo_user_id, user.id));
    await expect(run()).resolves.toEqual({ kind: 'succeeded', progress: SYNC_ERASURE_PROGRESS });
  });

  it('drains more than one leaf batch before succeeding', async () => {
    const user = await insertTestUser();
    const count = USER_DELETION_RESOURCE_BATCH_SIZE + 1;
    const sessionIds = Array.from({ length: count }, (_, index) => newSessionId(`b${index}`));
    for (const sessionId of sessionIds) {
      await insertSession(user.id, sessionId);
    }

    mockIngestDelete(user.id);

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: count },
    });
    expect(await remainingSessionIds(user.id)).toEqual([]);
  });

  it('deletes a leaf batch in parallel', async () => {
    const user = await insertTestUser();
    const sessionIds = [newSessionId('p0'), newSessionId('p1'), newSessionId('p2')];
    for (const sessionId of sessionIds) {
      await insertSession(user.id, sessionId);
    }

    let inFlight = 0;
    let maxInFlight = 0;
    mockDeletionFetch(async input => {
      const sessionId = sessionIdFromUrl(input);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 20));
      inFlight -= 1;
      await deleteSessionRow(user.id, sessionId);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 3 },
    });
    expect(maxInFlight).toBe(3);
  });

  it('nulls public_id before the ingest DELETE is sent', async () => {
    const user = await insertTestUser();
    const sessionId = newSessionId('pub');
    await insertSession(user.id, sessionId, undefined, '00000000-0000-4000-8000-000000000001');

    let publicIdAtDelete: string | null | undefined = 'unset';
    mockDeletionFetch(async input => {
      const sid = sessionIdFromUrl(input);
      publicIdAtDelete = await publicIdFor(user.id, sid);
      await deleteSessionRow(user.id, sid);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
    });
    expect(publicIdAtDelete).toBeNull();
  });

  it('deletes the shared share row in the transaction that clears public_id', async () => {
    const user = await insertTestUser();
    const sessionId = newSessionId('shared-erase');
    const publicId = '00000000-0000-4000-8000-000000000011';
    await insertSession(user.id, sessionId, undefined, publicId);
    await db.insert(shared_cloud_agent_sessions).values({
      public_id: publicId,
      kilo_user_id: user.id,
      session_id: sessionId,
      cloud_agent_session_id: 'workspace_11111111-1111-4111-8111-111111111111',
    });
    mockIngestDelete(user.id);

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
    });
    const rows = await db
      .select({ public_id: shared_cloud_agent_sessions.public_id })
      .from(shared_cloud_agent_sessions)
      .where(
        and(
          eq(shared_cloud_agent_sessions.kilo_user_id, user.id),
          eq(shared_cloud_agent_sessions.session_id, sessionId)
        )
      );
    expect(rows).toEqual([]);
  });

  it('deletes share rows for a user with no cli_sessions_v2 rows', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const userPublicId = '00000000-0000-4000-8000-000000000012';
    const otherPublicId = '00000000-0000-4000-8000-000000000013';
    await db.insert(shared_cloud_agent_sessions).values([
      {
        public_id: userPublicId,
        kilo_user_id: user.id,
        session_id: newSessionId('rowless'),
        cloud_agent_session_id: 'workspace_22222222-2222-4222-8222-222222222222',
      },
      {
        public_id: otherPublicId,
        kilo_user_id: other.id,
        session_id: newSessionId('survivor'),
        cloud_agent_session_id: 'workspace_33333333-3333-4333-8333-333333333333',
      },
    ]);
    mockDeletionFetch();

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: SYNC_ERASURE_PROGRESS });
    const remaining = await db
      .select({ public_id: shared_cloud_agent_sessions.public_id })
      .from(shared_cloud_agent_sessions);
    expect(remaining).toEqual([{ public_id: otherPublicId }]);
  });

  it('leaves public_id null when the ingest DELETE fails', async () => {
    const user = await insertTestUser();
    const sessionId = newSessionId('failpub');
    await insertSession(user.id, sessionId, undefined, '00000000-0000-4000-8000-000000000002');

    mockDeletionFetch(async () => new Response('unavailable', { status: 500 }));

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome.kind).toBe('retry');
    expect(await publicIdFor(user.id, sessionId)).toBeNull();
  });

  it('does not null public_id on a session owned by another user', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const targetId = newSessionId('targetpub');
    const otherId = newSessionId('otherpub');
    await insertSession(user.id, targetId, undefined, '00000000-0000-4000-8000-000000000003');
    await insertSession(other.id, otherId, undefined, '00000000-0000-4000-8000-000000000004');

    mockIngestDelete(user.id);

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
    });
    expect(await publicIdFor(other.id, otherId)).toBe('00000000-0000-4000-8000-000000000004');
  });

  it('continues after a 409 without dropping already-deleted siblings', async () => {
    const user = await insertTestUser();
    const keepId = newSessionId('keep');
    const dropId = newSessionId('drop');
    await insertSession(user.id, keepId);
    await insertSession(user.id, dropId);

    mockDeletionFetch(async input => {
      const sessionId = sessionIdFromUrl(input);
      if (sessionId === keepId) {
        return new Response(JSON.stringify({ success: false, error: 'session_not_leaf' }), {
          status: 409,
        });
      }
      await deleteSessionRow(user.id, sessionId);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'continue',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
    });
    expect(await remainingSessionIds(user.id)).toEqual([keepId]);
  });

  it('retries with session_worktree_deleting when the worktree guard refuses the whole batch', async () => {
    const user = await insertTestUser();
    const sessionIds = [newSessionId('wta'), newSessionId('wtb')];
    for (const sessionId of sessionIds) {
      await insertSession(user.id, sessionId);
    }
    mockDeletionFetch(async () => worktreeDeletingResponse());

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'session_worktree_deleting',
      httpStatusClass: '4xx',
      progress: SYNC_ERASURE_PROGRESS,
    });
    expect(await remainingSessionIds(user.id)).toEqual([...sessionIds].sort());
  });

  it('continues when the worktree guard refuses part of a batch and its siblings are deleted', async () => {
    const user = await insertTestUser();
    const refusedId = newSessionId('refused');
    const dropId = newSessionId('drop');
    await insertSession(user.id, refusedId);
    await insertSession(user.id, dropId);

    mockDeletionFetch(async input => {
      const sessionId = sessionIdFromUrl(input);
      if (sessionId === refusedId) return worktreeDeletingResponse();
      await deleteSessionRow(user.id, sessionId);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'continue',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
    });
    expect(await remainingSessionIds(user.id)).toEqual([refusedId]);
  });

  it('continues when a worktree refusal shares a batch with another conflict', async () => {
    const user = await insertTestUser();
    const refusedId = newSessionId('refused');
    const racingId = newSessionId('racing');
    await insertSession(user.id, refusedId);
    await insertSession(user.id, racingId);

    mockDeletionFetch(async input =>
      sessionIdFromUrl(input) === refusedId
        ? worktreeDeletingResponse()
        : new Response(JSON.stringify({ success: false, error: 'session_not_leaf' }), {
            status: 409,
          })
    );

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'continue', progress: SYNC_ERASURE_PROGRESS });
  });

  it('keeps earlier batches counted when a later batch is wholly refused by the worktree guard', async () => {
    const user = await insertTestUser();
    for (let index = 0; index < USER_DELETION_RESOURCE_BATCH_SIZE; index += 1) {
      await insertSession(user.id, newSessionId(`a${index}`));
    }
    const refusedId = newSessionId('z');
    await insertSession(user.id, refusedId);

    mockDeletionFetch(async input => {
      const sessionId = sessionIdFromUrl(input);
      if (sessionId === refusedId) return worktreeDeletingResponse();
      await deleteSessionRow(user.id, sessionId);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'session_worktree_deleting',
      httpStatusClass: '4xx',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: USER_DELETION_RESOURCE_BATCH_SIZE },
    });
    expect(await remainingSessionIds(user.id)).toEqual([refusedId]);
  });

  it('moves the step to attention after repeated worktree refusals through the task runner', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({
      google_user_email: `cli-v2-worktree-${crypto.randomUUID()}@example.com`,
    });
    const sessionId = newSessionId('stalled');
    await insertSession(user.id, sessionId);
    mockDeletionFetch(async () => worktreeDeletingResponse());

    const [enqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email, trustedUserId: user.id }],
    });
    if (enqueued.status !== 'enqueued') throw new Error('expected enqueued');
    await db
      .update(user_deletion_requests)
      .set({ status: UserDeletionRequestStatus.InProgress })
      .where(eq(user_deletion_requests.id, enqueued.requestId));
    const stepWhere = and(
      eq(user_deletion_steps.request_id, enqueued.requestId),
      eq(user_deletion_steps.step_key, UserDeletionStepKey.CliV2Sessions)
    );

    const observed: Array<{ status: string; window: number; errorCode: string | null }> = [];
    for (let attempt = 1; attempt <= USER_DELETION_MAX_ORDINARY_ATTEMPTS; attempt += 1) {
      const claimToken = crypto.randomUUID();
      const [claimed] = await db
        .update(user_deletion_steps)
        .set({
          status: UserDeletionStepStatus.Running,
          claim_token: claimToken,
          claimed_until: new Date(Date.now() + 60_000).toISOString(),
        })
        .where(stepWhere)
        .returning();
      if (!claimed) throw new Error('expected claimed step');

      const result = await runClaimedDeletionTask({
        stepId: claimed.id,
        claimToken,
        deadlineAt: Date.now() + 60_000,
      });
      expect(result.kind).toBe('applied');

      const [persisted] = await db.select().from(user_deletion_steps).where(stepWhere);
      observed.push({
        status: persisted.status,
        window: persisted.window_attempt_count,
        errorCode: persisted.last_error_code,
      });
    }

    expect(observed).toEqual(
      Array.from({ length: USER_DELETION_MAX_ORDINARY_ATTEMPTS }, (_, index) => ({
        status:
          index + 1 < USER_DELETION_MAX_ORDINARY_ATTEMPTS
            ? UserDeletionStepStatus.RetryWait
            : UserDeletionStepStatus.NeedsAttention,
        window: index + 1,
        errorCode: 'session_worktree_deleting',
      }))
    );
    const [finalStep] = await db.select().from(user_deletion_steps).where(stepWhere);
    expect(finalStep.progress_json).toEqual(SYNC_ERASURE_PROGRESS);
    expect(await remainingSessionIds(user.id)).toEqual([sessionId]);
  });

  it('stops starting another batch when the cron reserve is gone', async () => {
    const user = await insertTestUser();
    const count = USER_DELETION_RESOURCE_BATCH_SIZE + 1;
    for (let index = 0; index < count; index += 1) {
      await insertSession(user.id, newSessionId(`t${index}`));
    }

    let remainingMs = 60_000;
    mockIngestDelete(user.id, () => {
      remainingMs = 0;
    });

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(() => remainingMs),
    });

    expect(outcome).toEqual({
      kind: 'continue',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: USER_DELETION_RESOURCE_BATCH_SIZE },
    });
    expect(await remainingSessionIds(user.id)).toHaveLength(1);
  });

  it('keeps processed progress when a later batch fails', async () => {
    const user = await insertTestUser();
    const count = USER_DELETION_RESOURCE_BATCH_SIZE + 1;
    for (let index = 0; index < count; index += 1) {
      await insertSession(user.id, newSessionId(`f${index}`));
    }

    let deleted = 0;
    mockDeletionFetch(async input => {
      const sessionId = sessionIdFromUrl(input);
      if (deleted >= USER_DELETION_RESOURCE_BATCH_SIZE) {
        return new Response('unavailable', { status: 500 });
      }
      deleted += 1;
      await deleteSessionRow(user.id, sessionId);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'http_500',
      httpStatusClass: '5xx',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: USER_DELETION_RESOURCE_BATCH_SIZE },
    });
    expect(await remainingSessionIds(user.id)).toHaveLength(1);
  });

  it('treats a successful DELETE that leaves the row as an identity mismatch', async () => {
    const user = await insertTestUser();
    const sessionId = newSessionId('stuck');
    await insertSession(user.id, sessionId);
    mockDeletionFetch(async () => new Response(JSON.stringify({ success: true }), { status: 200 }));

    const outcome = await handleCliV2Sessions({
      request: { user_id: user.id } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome.kind).toBe('needs_attention');
    if (outcome.kind === 'needs_attention') {
      expect(outcome.errorCode).toBe('session_identity_mismatch');
    }
    expect(await remainingSessionIds(user.id)).toEqual([sessionId]);
  });

  it.each([
    { status: 200, outcome: { kind: 'needs_attention', errorCode: 'http_200' } },
    { status: 401, outcome: { kind: 'needs_attention', errorCode: 'http_401' } },
    { status: 403, outcome: { kind: 'needs_attention', errorCode: 'http_403' } },
    { status: 404, outcome: { kind: 'needs_attention', errorCode: 'http_404' } },
    { status: 429, outcome: { kind: 'rate_limited', retryAfterMs: 120_000 } },
    {
      status: 500,
      outcome: { kind: 'retry', errorCode: 'http_500', httpStatusClass: '5xx' },
    },
  ])('classifies an erasure response with status $status', async ({ status, outcome }) => {
    const user = await insertTestUser();
    const sessionId = newSessionId('syncfailure');
    await insertSession(user.id, sessionId);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status,
        headers: { 'Retry-After': '120' },
      })
    );

    await expect(
      handleCliV2Sessions({
        request: { user_id: user.id } as UserDeletionRequest,
        step: runningStep(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ ...outcome, progress: {} });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await remainingSessionIds(user.id)).toEqual([sessionId]);
  });

  it('repeats an unacknowledged erasure request on retry', async () => {
    const user = await insertTestUser();
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(new Response(null, { status: 202 }));
    const request = { user_id: user.id } as UserDeletionRequest;
    const first = await handleCliV2Sessions({
      request,
      step: runningStep(),
      context: handlerContext(),
    });
    expect(first).toEqual({
      kind: 'retry',
      errorCode: 'connection_failure',
      httpStatusClass: 'network',
      progress: {},
    });
    if (first.kind !== 'retry') throw new Error('expected retry');

    await expect(
      handleCliV2Sessions({
        request,
        step: runningStep(first.progress),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'succeeded', progress: SYNC_ERASURE_PROGRESS });
    expect(fetchSpy.mock.calls.map(([input, init]) => [String(input), init?.body])).toEqual([
      [`${syncBase()}${encodeURIComponent(user.id)}/erase`, undefined],
      [`${syncBase()}${encodeURIComponent(user.id)}/erase`, undefined],
    ]);
  });

  it('trims trailing slashes from the local Session Sync base', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SESSION_SYNC_WORKER_URL_FOR_TEST: 'http://127.0.0.1:8820/',
    });
    const user = await insertTestUser();
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));

    await expect(
      handleCliV2Sessions({
        request: { user_id: user.id } as UserDeletionRequest,
        step: runningStep(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'succeeded', progress: SYNC_ERASURE_PROGRESS });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      `http://127.0.0.1:8820/internal/users/${encodeURIComponent(user.id)}/erase`,
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('keeps an accepted erasure checkpoint during ingest retries', async () => {
    const user = await insertTestUser();
    const sessionId = newSessionId('synccheckpoint');
    await insertSession(user.id, sessionId);
    const fetchSpy = mockDeletionFetch(async () => new Response(null, { status: 503 }));
    const request = { user_id: user.id } as UserDeletionRequest;
    const first = await handleCliV2Sessions({
      request,
      step: runningStep(),
      context: handlerContext(),
    });
    expect(first).toEqual({
      kind: 'retry',
      errorCode: 'http_503',
      httpStatusClass: '5xx',
      progress: SYNC_ERASURE_PROGRESS,
    });
    if (first.kind !== 'retry') throw new Error('expected retry');
    fetchSpy.mockClear();
    mockIngestDelete(user.id);

    await expect(
      handleCliV2Sessions({
        request,
        step: runningStep(first.progress),
        context: handlerContext(),
      })
    ).resolves.toEqual({
      kind: 'succeeded',
      progress: { ...SYNC_ERASURE_PROGRESS, processed_count: 1 },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      `${INGEST_BASE}${encodeURIComponent(sessionId)}`,
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('defers erasure while the handler deadline reserve is exhausted', async () => {
    const user = await insertTestUser();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(
      handleCliV2Sessions({
        request: { user_id: user.id } as UserDeletionRequest,
        step: runningStep(),
        context: handlerContext(() => 0),
      })
    ).resolves.toEqual({ kind: 'continue', progress: {} });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('handles authoritative absence without touching database', async () => {
    const outcome = await handleCliV2Sessions({
      request: {
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      } as UserDeletionRequest,
      step: runningStep(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
  });
});

function runningStep(progress: UserDeletionTaskProgress = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.CliV2Sessions,
    status: UserDeletionStepStatus.Running,
    progress_json: progress,
  } as UserDeletionStep;
}

function handlerContext(remainingMs: () => number = () => 60_000): DeletionHandlerContext {
  return {
    requestId: 'req-cli-v2',
    stepKey: UserDeletionStepKey.CliV2Sessions,
    claimToken: 'claim',
    deadlineAt: Date.now() + remainingMs(),
    remainingMs,
    signal: new AbortController().signal,
  };
}

function newSessionId(label: string): string {
  return `ses_${label}${crypto.randomUUID().replaceAll('-', '')}`.slice(0, 30);
}

async function insertSession(
  userId: string,
  sessionId: string,
  parentSessionId?: string,
  publicId?: string
) {
  await db.insert(cli_sessions_v2).values({
    session_id: sessionId,
    kilo_user_id: userId,
    parent_session_id: parentSessionId,
    public_id: publicId,
    created_on_platform: 'cli',
  });
}

async function deleteSessionRow(userId: string, sessionId: string) {
  await db
    .delete(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, userId), eq(cli_sessions_v2.session_id, sessionId))
    );
}

async function remainingSessionIds(userId: string): Promise<string[]> {
  const rows = await db
    .select({ session_id: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.kilo_user_id, userId));
  return rows.map(row => row.session_id).sort();
}

async function publicIdFor(userId: string, sessionId: string): Promise<string | null> {
  const rows = await db
    .select({ public_id: cli_sessions_v2.public_id })
    .from(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, userId), eq(cli_sessions_v2.session_id, sessionId))
    );
  return rows[0]?.public_id ?? null;
}

function sessionIdFromUrl(input: RequestInfo | URL): string {
  const url = String(input);
  if (!url.startsWith(INGEST_BASE)) {
    throw new Error(`unexpected fetch ${url}`);
  }
  return decodeURIComponent(url.slice(INGEST_BASE.length));
}

function mockIngestDelete(userId: string, onDelete?: () => void) {
  const deleted: string[] = [];
  mockDeletionFetch(async input => {
    const sessionId = sessionIdFromUrl(input);
    await deleteSessionRow(userId, sessionId);
    deleted.push(sessionId);
    onDelete?.();
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });
  return deleted;
}

function mockDeletionFetch(ingest?: typeof fetch) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).startsWith(syncBase())) return new Response(null, { status: 202 });
    if (!ingest) throw new Error(`unexpected fetch ${String(input)}`);
    return ingest(input, init);
  });
}

function worktreeDeletingResponse(): Response {
  return new Response(JSON.stringify({ success: false, error: 'worktree_deleting' }), {
    status: 409,
  });
}
