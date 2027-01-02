import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import {
  buildHomeWidgetData,
  buildHomeWidgetPresentation,
  homeWidgetRefreshAt,
} from '@kilocode/app-shared/home-widget';
import { kilocode_users } from '@kilocode/db/schema';
import { ACTIVE_SESSIONS_REFUSAL_ID_HEADER } from '@kilocode/session-ingest-contracts';
import { ANSWER_BUDGET_ERROR_NAME } from '@kilocode/web-shared/lib/observability/answer-budget-error';
import { db } from '@kilocode/web-shared/lib/drizzle';

import { buildGlanceableDeliveryForUser } from '@/lib/glanceable-agents-snapshot-server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import {
  ActiveSessionsReadError,
  HostedCandidatesReadError,
} from '@/lib/active-sessions-read-error';
import { fetchWithinBudget, ServiceFetchTimeoutError } from '@/lib/bounded-service-fetch';

jest.mock('@/lib/glanceable-agents-snapshot-server', () => ({
  buildGlanceableDeliveryForUser: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: { kilocode_users: { findFirst: jest.fn() } },
    select: () => ({
      from: () => ({
        where: async () => [],
        leftJoin: () => ({
          leftJoin: () => ({ leftJoinLateral: async () => [] }),
        }),
      }),
    }),
    selectDistinct: () => ({
      from: () => ({
        where: () => ({
          as: () => ({ sessionId: 'followed_sessions.session_id' }),
        }),
      }),
    }),
  },
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  SESSION_INGEST_WORKER_URL: 'https://ingest.example.test',
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: async () => 'test-token',
}));
jest.mock('@/lib/session-ingest-web-request', () => ({
  assertSessionIngestWebDestination: () => {},
  sessionIngestWebRequest: async (path: string) => ({
    url: `https://ingest.example.test${path}`,
    init: {
      headers: {
        Authorization: 'Bearer test-token',
        'x-kilo-service-authorization': 'Bearer fixture-sts-service',
      },
      redirect: 'error' as const,
    },
  }),
}));
jest.mock('@/lib/bounded-service-fetch', () => ({
  ...jest.requireActual('@/lib/bounded-service-fetch'),
  fetchWithinBudget: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));

import { POST } from './route';

const mockedAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedBuild = jest.mocked(buildGlanceableDeliveryForUser);
const mockAccountLookup = jest.mocked(
  db.query.kilocode_users.findFirst<{ columns: { blocked_at: true; blocked_reason: true } }>
);
const mockFetch = jest.mocked(fetchWithinBudget);
const { buildGlanceableDeliveryForUser: actualBuild } = jest.requireActual<{
  buildGlanceableDeliveryForUser: typeof buildGlanceableDeliveryForUser;
}>('@/lib/glanceable-agents-snapshot-server');

function ingestResponse(status: number, refusalId?: string, redirected = false): Response {
  const response = new Response(null, {
    status,
    headers: refusalId ? { [ACTIVE_SESSIONS_REFUSAL_ID_HEADER]: refusalId } : {},
  });
  jest.spyOn(response, 'redirected', 'get').mockReturnValue(redirected);
  return response;
}

function request(body: unknown = { userId: 'oauth/user-1', organizationId: 'org-1' }): NextRequest {
  return new NextRequest('https://app.example.test/api/internal/glanceable-agents-snapshot', {
    method: 'POST',
    headers: { 'x-internal-secret': 'glanceable-snapshot-secret' },
    body: JSON.stringify(body),
  });
}

/**
 * The error `listActiveSessions` throws when its answer budget expires: a
 * service-unavailable TRPC error with an `AnswerBudgetError` cause. The real
 * producer's shape is asserted in `active-sessions-list.deadline.test.ts`, so
 * this fixture only has to match the contract the route consumes.
 */
function answerBudgetExpiry(): TRPCError {
  const cause = new Error('live cloud-agent candidates exceeded the active-sessions budget');
  cause.name = ANSWER_BUDGET_ERROR_NAME;
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Active sessions took too long to resolve',
    cause,
  });
}

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'glanceable-snapshot-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('POST /api/internal/glanceable-agents-snapshot', () => {
  beforeEach(() => {
    mockedAccess.mockReset();
    mockedBuild.mockReset().mockImplementation(actualBuild);
    mockAccountLookup.mockReset();
    mockFetch.mockReset();
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['an unknown property', { userId: 'oauth/user-1', organizationId: 'org-1', extra: true }],
    ['an empty user id', { userId: '', organizationId: 'org-1' }],
    ['an empty organization id', { userId: 'oauth/user-1', organizationId: '' }],
  ])('answers 400 for %s', async (_label, body) => {
    const response = await POST(request(body));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid body' });
    expect(mockedAccess).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('publishes a complete snapshot and counts it once', async () => {
    const now = Date.now();
    const data = buildHomeWidgetData({
      sessions: [],
      userId: 'user-1',
      organizationId: 'org-1',
      now,
    });
    mockedBuild.mockResolvedValue({
      response: {
        ...data,
        home: buildHomeWidgetPresentation(data, now),
        refreshAt: homeWidgetRefreshAt(data, now),
      },
      liveActivitySnapshot: data.snapshot,
      sessionCards: [],
    });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ...data.snapshot,
      homeWidgetDetails: data.details,
      liveActivitySnapshot: data.snapshot,
      sessionCards: [],
    });
    expect(console.info).toHaveBeenCalledTimes(1);
    expect(console.info).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        reason: 'complete',
        stage: 'snapshot',
        status: 200,
      })
    );
  });

  it.each(['operation', 'fetch_headers', 'response_body'] as const)(
    'counts %s deadlines once and returns no snapshot',
    async stage => {
      mockedBuild.mockRejectedValue(
        new ActiveSessionsReadError({ reason: 'read_deadline', stage })
      );
      const response = await POST(request());
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Snapshot temporarily unavailable' });
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'glanceable_agents_snapshot_outcome',
          reason: 'read_deadline',
          stage,
          status: 503,
        })
      );
      expect(console.error).not.toHaveBeenCalled();
      expect(mockAccountLookup).not.toHaveBeenCalled();
    }
  );

  it('answers 503 and warns once for credential unavailability', async () => {
    mockedBuild.mockRejectedValue(
      new ActiveSessionsReadError({ reason: 'credential_unavailable', stage: 'operation' })
    );

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Snapshot temporarily unavailable' });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        reason: 'credential_unavailable',
        stage: 'operation',
        status: 503,
      })
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it('rethrows a non-retryable credential failure at error level', async () => {
    const error = new ActiveSessionsReadError({
      reason: 'credential_failure',
      stage: 'operation',
    });
    mockedBuild.mockRejectedValue(error);

    await expect(POST(request())).rejects.toBe(error);

    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        reason: 'credential_failure',
        stage: 'operation',
        status: 500,
      })
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('preserves 503 when ingest does not return headers in time', async () => {
    mockFetch.mockRejectedValue(new ServiceFetchTimeoutError(4500, 4500, 'fetch_headers'));
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Snapshot temporarily unavailable' });
    expect(console.error).not.toHaveBeenCalled();
    expect(mockAccountLookup).not.toHaveBeenCalled();
  });

  it('answers 503 and warns once for a retryable answer-budget expiry', async () => {
    // The active-sessions list reports its own budget expiry in its structured
    // event; this route must classify the same failure as retryable instead of
    // reporting it as an unexpected defect.
    mockedBuild.mockRejectedValue(answerBudgetExpiry());

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Snapshot temporarily unavailable' });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        reason: 'active_sessions_budget_exhausted',
        stage: 'snapshot',
        status: 503,
      })
    );
    expect(console.error).not.toHaveBeenCalled();
    expect(mockAccountLookup).not.toHaveBeenCalled();
  });

  it('answers 500 at error level for a service-unavailable failure without an answer-budget cause', async () => {
    const error = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session ingest is unavailable',
    });
    mockedBuild.mockRejectedValue(error);

    await expect(POST(request())).rejects.toBe(error);

    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        reason: 'unexpected_failure',
        stage: 'snapshot',
        status: 500,
      })
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'http_error' as const, status: 500 },
    { reason: 'http_error' as const, status: null },
    { reason: 'transport_error' as const, status: null },
    { reason: 'timeout' as const, status: null },
    { reason: 'credential_unavailable' as const, status: null },
    { reason: 'summaries_unavailable' as const, status: null },
  ])(
    'answers 503 and warns once for a retryable hosted summaries failure ($reason)',
    async ({ reason, status }) => {
      mockedBuild.mockRejectedValue(
        new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Active sessions are unavailable',
          cause: new HostedCandidatesReadError(reason, status),
        })
      );

      const response = await POST(request());

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Snapshot temporarily unavailable' });
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'glanceable_agents_snapshot_outcome',
          reason: 'hosted_summaries_unavailable',
          upstreamReason: reason,
          ...(status !== null ? { upstreamStatus: status } : {}),
          stage: 'snapshot',
          status: 503,
        })
      );
      expect(console.error).not.toHaveBeenCalled();
    }
  );

  it.each([
    { reason: 'rejected' as const, status: 403 },
    { reason: 'http_error' as const, status: 403 },
    { reason: 'sender_refused' as const, status: null },
    { reason: 'unconfigured' as const, status: null },
    { reason: 'invalid_response' as const, status: 200 },
  ])(
    'rethrows a non-retryable hosted summaries failure ($reason) at error level',
    async ({ reason, status }) => {
      const error = new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Active sessions are unavailable',
        cause: new HostedCandidatesReadError(reason, status),
      });
      mockedBuild.mockRejectedValue(error);

      await expect(POST(request())).rejects.toBe(error);
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(console.warn).not.toHaveBeenCalled();
    }
  );

  it.each([
    { blocked_at: new Date(0).toISOString(), blocked_reason: null },
    { blocked_at: null, blocked_reason: 'test block' },
  ])('returns a generic 403 and warns once for a blocked account (%j)', async account => {
    const refusalId = crypto.randomUUID();
    mockFetch.mockResolvedValue(ingestResponse(401, refusalId));
    mockAccountLookup.mockResolvedValue(account);

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(await response.text()).toBe('');
    expect([...response.headers]).toEqual([]);
    expect(mockAccountLookup).toHaveBeenCalledTimes(1);
    expect(mockAccountLookup).toHaveBeenCalledWith({
      columns: { blocked_at: true, blocked_reason: true },
      where: eq(kilocode_users.id, 'oauth/user-1'),
    });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        reason: 'upstream_non_ok',
        stage: 'fetch_headers',
        upstreamStatus: 401,
        refusalId,
        classification: 'account_blocked',
        status: 403,
      })
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each(['missing', 'unblocked'])(
    'rethrows the upstream 401 without a lookup failure code for a %s account',
    async result => {
      const refusalId = crypto.randomUUID();
      mockFetch.mockResolvedValue(ingestResponse(401, refusalId));
      mockAccountLookup.mockResolvedValue(
        result === 'missing' ? undefined : { blocked_at: null, blocked_reason: null }
      );
      await expectUpstreamError(401, refusalId);
      expect(mockAccountLookup).toHaveBeenCalledTimes(1);
    }
  );

  it('counts a lookup failure without replacing the original upstream error', async () => {
    const failure = {
      reason: 'upstream_non_ok',
      stage: 'fetch_headers',
      upstreamStatus: 401,
      refusalId: crypto.randomUUID(),
    } as const;
    const upstreamError = new ActiveSessionsReadError(failure);
    mockedBuild.mockRejectedValueOnce(upstreamError);
    mockAccountLookup.mockRejectedValueOnce(new Error('database read failed'));

    await expect(POST(request())).rejects.toBe(upstreamError);

    expect(mockAccountLookup).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        ...failure,
        failureCode: 'account_block_lookup_failed',
        status: 500,
      })
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([
    { upstreamStatus: 401, header: 'missing', redirected: false },
    { upstreamStatus: 401, header: 'invalid', redirected: false },
    { upstreamStatus: 401, header: 'valid', redirected: true },
    { upstreamStatus: 307, header: 'valid', redirected: false },
    { upstreamStatus: 403, header: 'valid', redirected: false },
    { upstreamStatus: 500, header: 'valid', redirected: false },
    { upstreamStatus: 503, header: 'valid', redirected: false },
  ])(
    'rethrows status $upstreamStatus with $header ID (redirected=$redirected) without a lookup',
    async ({ upstreamStatus, header, redirected }) => {
      const refusalId = header === 'valid' ? crypto.randomUUID() : undefined;
      mockFetch.mockResolvedValue(
        ingestResponse(
          upstreamStatus,
          header === 'invalid' ? 'invalid-refusal-id' : refusalId,
          redirected
        )
      );
      await expectUpstreamError(upstreamStatus, redirected ? undefined : refusalId);
      expect(mockAccountLookup).not.toHaveBeenCalled();
    }
  );

  async function expectUpstreamError(upstreamStatus: number, refusalId?: string): Promise<void> {
    const failure = {
      reason: 'upstream_non_ok',
      stage: 'fetch_headers',
      upstreamStatus,
      refusalId,
    } as const;
    await expect(POST(request())).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch active sessions: upstream_non_ok (fetch_headers)',
      failure,
    });
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      JSON.stringify({ event: 'glanceable_agents_snapshot_outcome', ...failure, status: 500 })
    );
    expect(console.warn).not.toHaveBeenCalled();
  }

  it('retains framework error capture for unexpected build failures', async () => {
    const error = new Error('unexpected build failure');
    mockedBuild.mockRejectedValue(error);
    await expect(POST(request())).rejects.toBe(error);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        reason: 'unexpected_failure',
        stage: 'snapshot',
        status: 500,
      })
    );
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'answers 403 for a %s access denial while the snapshot build is in flight',
    async code => {
      const accessGate = Promise.withResolvers<void>();
      mockedAccess.mockImplementationOnce(async () => {
        await accessGate.promise;
        throw new TRPCError({ code });
      });
      const snapshotRejection = new Error('in-flight snapshot failure');
      mockedBuild.mockRejectedValueOnce(snapshotRejection);

      const responsePromise = POST(request());
      for (let i = 0; i < 50 && mockedBuild.mock.calls.length === 0; i += 1) {
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(mockedBuild).toHaveBeenCalledTimes(1);
      expect(mockedBuild).toHaveBeenCalledWith(
        { userId: 'oauth/user-1', organizationId: 'org-1' },
        expect.any(AbortSignal)
      );
      const signal = mockedBuild.mock.calls[0]?.[1];
      expect(signal?.aborted).toBe(false);

      try {
        accessGate.resolve();
        const response = await responsePromise;
        expect(signal?.aborted).toBe(true);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'Unauthorized' });
        // Give the discarded snapshot rejection a turn to surface if unhandled.
        await Promise.resolve();
      } finally {
        accessGate.resolve();
      }
    }
  );

  it('aborts the snapshot build when the access check itself fails', async () => {
    // The worker ends every session card on a 403, so a database failure must
    // not look like a lost scope.
    mockedAccess.mockRejectedValue(new Error('connection reset'));
    mockedBuild.mockRejectedValue(new Error('in-flight snapshot failure'));
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Organization access check failed' });
    expect(mockedBuild).toHaveBeenCalledTimes(1);
    const signal = mockedBuild.mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(true);
  });

  it('starts the snapshot build concurrently with the membership check', async () => {
    const accessGate = Promise.withResolvers<void>();
    let accessSettled = false;
    mockedAccess.mockImplementationOnce(async () => {
      await accessGate.promise;
      accessSettled = true;
      return 'member';
    });
    let buildStartedWhileAccessPending = false;
    mockedBuild.mockImplementationOnce(async () => {
      buildStartedWhileAccessPending = !accessSettled;
      return {
        response: {
          snapshot: {
            status: 'happy',
            running: 0,
            needsInput: 0,
            needsInputSince: null,
            updatedAt: new Date(0).toISOString(),
          },
          details: {},
          home: {},
          refreshAt: new Date(0).toISOString(),
        },
        liveActivitySnapshot: {},
        sessionCards: [],
      } as never;
    });

    const responsePromise = POST(request());
    for (let i = 0; i < 50 && mockedBuild.mock.calls.length === 0; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    try {
      expect(mockedBuild).toHaveBeenCalledTimes(1);
      expect(accessSettled).toBe(false);
    } finally {
      accessGate.resolve();
    }

    const response = await responsePromise;
    expect(buildStartedWhileAccessPending).toBe(true);
    expect(response.status).toBe(200);
  });
});
