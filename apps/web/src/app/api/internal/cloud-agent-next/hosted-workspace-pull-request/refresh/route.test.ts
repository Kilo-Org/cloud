import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { currentTraceContext } from '@kilocode/web-shared/lib/observability/trace-context';
import type * as routeModule from './route';

const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
const userId = 'oauth/google:workspace-owner';

let POST: typeof routeModule.POST;
let authorized = true;

type CandidateRow = { session: { session_id: string } };

const mockRefresh = jest.fn<
  (
    ownerUserId: string,
    row: CandidateRow,
    sessionId: string
  ) => Promise<{
    associatedPr: { number: number } | null;
  }>
>();
const mockFindUserById = jest.fn<(id: string) => Promise<{ id: string; is_admin: boolean } | null>>(
  async () => ({ id: userId, is_admin: false })
);
const mockLeftJoinLateral = jest.fn(() => ({ where: mockWhere }));
const mockLimit = jest.fn<() => Promise<CandidateRow[]>>();
const mockOrderBy = jest.fn(() => ({ limit: mockLimit }));
const mockWhere = jest.fn(() => ({ orderBy: mockOrderBy }));
const mockInnerJoin = jest.fn(() => ({ leftJoinLateral: mockLeftJoinLateral }));
const mockFrom = jest.fn(() => ({ innerJoin: mockInnerJoin }));
const mockSelect = jest.fn(() => ({ from: mockFrom }));

jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalRouteRequest: () =>
    authorized
      ? { credential: 'legacy' }
      : new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
}));

jest.mock('@/routers/cli-sessions-v2-router', () => ({
  associatedPrRefreshRowSelect: { session: {} },
  joinedMixedSessionAssociatedPrRefresh: {},
  refreshAssociatedPullRequestForSession: (
    ownerUserId: string,
    row: CandidateRow,
    sessionId: string
  ) => mockRefresh(ownerUserId, row, sessionId),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: { select: mockSelect } }));

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: mockFindUserById,
}));

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request(
    'http://localhost/api/internal/cloud-agent-next/hosted-workspace-pull-request/refresh',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }
  );
}

function validBody(overrides: Record<string, unknown> = {}) {
  return { workspaceId, userId, organizationId: null, ...overrides };
}

function sessions(...ids: string[]) {
  mockLimit.mockResolvedValue(ids.map(sessionId => ({ session: { session_id: sessionId } })));
}

beforeEach(async () => {
  jest.clearAllMocks();
  authorized = true;
  mockFindUserById.mockResolvedValue({ id: userId, is_admin: false });
  sessions('workspace_11111111-1111-4111-8111-111111111111');
  mockRefresh.mockResolvedValue({ associatedPr: { number: 142 } });
  ({ POST } = await import('./route'));
});

describe('POST internal hosted workspace PR refresh', () => {
  it('rejects an unauthorized internal caller before reading the workspace', async () => {
    authorized = false;

    const response = await POST(request(validBody()));

    expect(response.status).toBe(401);
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('rejects malformed bodies', async () => {
    const response = await POST(request({ workspaceId: 'not-a-workspace', userId }));

    expect(response.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it('returns not found when the workspace has no authorized root session', async () => {
    sessions();

    const response = await POST(request(validBody()));

    expect(response.status).toBe(404);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('returns not found when the owner user no longer exists', async () => {
    mockFindUserById.mockResolvedValueOnce(null as never);

    const response = await POST(request(validBody()));

    expect(response.status).toBe(404);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('calls the refresh helper directly with the loaded workspace row', async () => {
    const response = await POST(request(validBody()));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'refreshed', retryAt: null });
    expect(mockRefresh).toHaveBeenCalledWith(
      userId,
      {
        session: { session_id: 'workspace_11111111-1111-4111-8111-111111111111' },
      },
      'workspace_11111111-1111-4111-8111-111111111111'
    );
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('reports no PR through one rate-limited refresh attempt', async () => {
    mockRefresh.mockResolvedValueOnce({ associatedPr: null });

    const response = await POST(request(validBody()));

    await expect(response.json()).resolves.toEqual({ status: 'no_pr', retryAt: null });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('maps the no-integration refusal without losing the response contract', async () => {
    mockRefresh.mockRejectedValueOnce(
      new TRPCError({
        code: 'BAD_REQUEST',
        message: 'No GitHub integration configured for this session',
        cause: { reason: 'no_integration' },
      })
    );

    const response = await POST(request(validBody()));

    await expect(response.json()).resolves.toEqual({ status: 'no_integration', retryAt: null });
  });

  it('falls back to the TRPC code for unrecognized causes and strips extra cause keys', async () => {
    mockRefresh.mockRejectedValueOnce(
      new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'Rate limited with an unrecognized cause',
        cause: { reason: 'future_reason', retryAt: '2026-10-22T00:00:00.000Z' },
      })
    );
    let response = await POST(request(validBody()));
    await expect(response.json()).resolves.toEqual({ status: 'rate_limited', retryAt: null });

    mockRefresh.mockRejectedValueOnce(
      new TRPCError({
        code: 'BAD_REQUEST',
        message: 'No GitHub integration configured for this session',
        cause: { reason: 'no_integration', futureField: true },
      })
    );
    response = await POST(request(validBody()));
    await expect(response.json()).resolves.toEqual({ status: 'no_integration', retryAt: null });
  });

  it('maps rate limiting with its retry time', async () => {
    mockRefresh.mockRejectedValueOnce(
      new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'GitHub rate limit reached',
        cause: { reason: 'rate_limited', retryAt: '2026-10-22T00:00:00.000Z' },
      })
    );

    const response = await POST(request(validBody()));

    await expect(response.json()).resolves.toEqual({
      status: 'rate_limited',
      retryAt: '2026-10-22T00:00:00.000Z',
    });
  });

  it('maps a throttled refresh', async () => {
    mockRefresh.mockRejectedValueOnce(
      new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'Already attempted',
        cause: { reason: 'throttled', retryAt: '2026-10-22T00:00:00.000Z' },
      })
    );

    const response = await POST(request(validBody()));

    await expect(response.json()).resolves.toEqual({
      status: 'throttled',
      retryAt: '2026-10-22T00:00:00.000Z',
    });
  });

  it('derives status from the recognized failure cause even when the TRPC code disagrees', async () => {
    mockRefresh.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Malformed installation',
        cause: { reason: 'malformed_installation' },
      })
    );
    let response = await POST(request(validBody()));
    await expect(response.json()).resolves.toEqual({ status: 'failed', retryAt: null });

    mockRefresh.mockRejectedValueOnce(
      new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'Budget unavailable',
        cause: { reason: 'unavailable', retryAt: '2026-10-22T00:00:00.000Z' },
      })
    );
    response = await POST(request(validBody()));
    await expect(response.json()).resolves.toEqual({
      status: 'unavailable',
      retryAt: '2026-10-22T00:00:00.000Z',
    });
  });

  it('keeps validated trace context active for the refresh helper without forwarding request headers', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7';
    let observed: ReturnType<typeof currentTraceContext> = {
      traceparent: 'unset',
      traceId: 'unset',
    };
    mockRefresh.mockImplementationOnce(async () => {
      observed = currentTraceContext();
      return { associatedPr: { number: 142 } };
    });

    const response = await POST(
      request(validBody(), {
        traceparent,
        tracestate,
        authorization: 'Bearer internal-secret',
        cookie: 'session=internal-secret',
      })
    );

    expect(response.status).toBe(200);
    expect(observed).toEqual({
      traceparent,
      tracestate,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
    expect(mockRefresh).toHaveBeenCalledWith(
      userId,
      { session: { session_id: 'workspace_11111111-1111-4111-8111-111111111111' } },
      'workspace_11111111-1111-4111-8111-111111111111'
    );
  });

  it('drops a malformed tracestate while preserving the trace context', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    let observed: ReturnType<typeof currentTraceContext> = {
      traceparent: 'unset',
      traceId: 'unset',
    };
    mockRefresh.mockImplementationOnce(async () => {
      observed = currentTraceContext();
      return { associatedPr: { number: 142 } };
    });

    const response = await POST(
      request(validBody(), {
        traceparent,
        tracestate: 'a'.repeat(513),
      })
    );

    expect(response.status).toBe(200);
    expect(observed).toEqual({
      traceparent,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('drops the entire trace context for a malformed traceparent', async () => {
    let observed: ReturnType<typeof currentTraceContext> = {
      traceparent: 'unset',
      traceId: 'unset',
    };
    mockRefresh.mockImplementationOnce(async () => {
      observed = currentTraceContext();
      return { associatedPr: { number: 142 } };
    });

    const response = await POST(
      request(validBody(), {
        traceparent: `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
        tracestate: 'congo=t61rcWkgMzE',
      })
    );

    expect(response.status).toBe(200);
    expect(observed).toBeUndefined();
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not set ambient trace context or forward non-trace headers when untraced', async () => {
    let observed: ReturnType<typeof currentTraceContext> = {
      traceparent: 'unset',
      traceId: 'unset',
    };
    mockRefresh.mockImplementationOnce(async () => {
      observed = currentTraceContext();
      return { associatedPr: { number: 142 } };
    });

    const response = await POST(
      request(validBody(), {
        authorization: 'Bearer internal-secret',
        cookie: 'session=internal-secret',
        'x-internal-credential': 'secret',
      })
    );

    expect(response.status).toBe(200);
    expect(observed).toBeUndefined();
    expect(mockRefresh).toHaveBeenCalledWith(
      userId,
      { session: { session_id: 'workspace_11111111-1111-4111-8111-111111111111' } },
      'workspace_11111111-1111-4111-8111-111111111111'
    );
  });

  it('maps budget unavailability and GitHub failure', async () => {
    mockRefresh.mockRejectedValueOnce(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Cached data is unchanged' })
    );
    let response = await POST(request(validBody()));
    await expect(response.json()).resolves.toEqual({ status: 'unavailable', retryAt: null });

    mockRefresh.mockRejectedValueOnce(
      new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch pull request',
        cause: { reason: 'fetch_failed' },
      })
    );
    response = await POST(request(validBody()));
    await expect(response.json()).resolves.toEqual({ status: 'failed', retryAt: null });
  });
});
