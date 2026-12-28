/**
 * @jest-environment node
 *
 * The upstream failure branches must report the failed call as a retryable
 * outage — with or without the cloud-agent merge — instead of answering a bare
 * `{ sessions: [] }` that reads as "nothing runs".
 */
/* eslint-disable import/first -- the fakes must be installed before the module under test loads */

const bodyText = jest.fn(async () => 'upstream failure detail');
const cancelBody = jest.fn(async () => undefined);
const nonOkResponse = {
  ok: false,
  status: 503,
  statusText: 'Service Unavailable',
  json: async () => ({}),
  body: { cancel: cancelBody },
  text: bodyText,
};
const mockFetchWithinBudget = jest.fn<Promise<unknown>, []>(async () => nonOkResponse);
const mockBoundedToken = jest.fn<Promise<string>, []>(async () => 'test-token');
const mockDbSelect = jest.fn<unknown, unknown[]>(() => {
  throw new Error('the failure branch must not fall through to a database read');
});

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: 'https://session-ingest.test',
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: () => mockBoundedToken(),
}));

jest.mock('@/lib/session-ingest-web-request', () => ({
  assertSessionIngestWebDestination: () => {},
  sessionIngestWebRequest: async (path: string) => ({
    url: `https://session-ingest.test${path}`,
    init: {
      headers: {
        Authorization: `Bearer ${await mockBoundedToken()}`,
        'x-kilo-service-authorization': 'Bearer fixture-sts-service',
      },
      redirect: 'error' as const,
    },
  }),
}));

jest.mock('@/lib/bounded-service-fetch', () => ({
  ...jest.requireActual('@/lib/bounded-service-fetch'),
  fetchWithinBudget: () => mockFetchWithinBudget(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: (...args: unknown[]) => mockDbSelect(...args),
  },
}));

jest.mock('@/lib/session-associated-pr', () => {
  const { z } = jest.requireActual('zod');
  const actual = jest.requireActual('@/lib/session-associated-pr');
  return {
    sessionAssociatedPr: actual.sessionAssociatedPr,
    associatedPrSchema: z.object({}).passthrough(),
    formatAssociatedPr: () => null,
  };
});

import { listActiveSessions } from './active-sessions-list';
import { ServiceFetchTimeoutError } from './bounded-service-fetch';
import { ACTIVE_SESSIONS_REFUSAL_ID_HEADER } from '@kilocode/session-ingest-contracts';
import { ServiceSenderCredentialError } from '@kilocode/web-shared/lib/service-sender-auth';

const unavailable = { code: 'SERVICE_UNAVAILABLE', message: 'Session ingest is unavailable' };

beforeEach(() => {
  bodyText.mockClear();
  cancelBody.mockClear();
  mockFetchWithinBudget.mockClear();
  mockFetchWithinBudget.mockImplementation(async () => nonOkResponse);
  mockBoundedToken.mockClear();
  mockBoundedToken.mockImplementation(async () => 'test-token');
  mockDbSelect.mockClear();
});

describe('listActiveSessions upstream failure', () => {
  const completeRead = {
    userId: 'user-1',
    organizationId: null,
    includeCloudAgentSessions: false,
    requireCompleteSnapshot: true,
  };

  it('accepts a complete empty upstream result', async () => {
    mockFetchWithinBudget.mockResolvedValueOnce(Response.json({ sessions: [] }));
    await expect(listActiveSessions(completeRead)).resolves.toEqual({ sessions: [] });
  });

  it.each([401, 403, 503])(
    'preserves upstream status %i without reading the body',
    async status => {
      const refusalId = crypto.randomUUID();
      const response = new Response('upstream failure detail', {
        status,
        headers: { [ACTIVE_SESSIONS_REFUSAL_ID_HEADER]: refusalId },
      });
      const json = jest.spyOn(response, 'json');
      const text = jest.spyOn(response, 'text');
      mockFetchWithinBudget.mockResolvedValueOnce(response);
      await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        failure: {
          reason: 'upstream_non_ok',
          stage: 'fetch_headers',
          upstreamStatus: status,
          refusalId,
        },
      });
      expect(json).not.toHaveBeenCalled();
      expect(text).not.toHaveBeenCalled();
    }
  );

  it('does not retain a refusal header with an unrecognized format', async () => {
    mockFetchWithinBudget.mockResolvedValueOnce(
      new Response(null, {
        status: 401,
        headers: { [ACTIVE_SESSIONS_REFUSAL_ID_HEADER]: 'not-an-opaque-id' },
      })
    );
    await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
      failure: { refusalId: undefined },
    });
  });

  it('keeps a typed header deadline retryable', async () => {
    mockFetchWithinBudget.mockRejectedValueOnce(
      new ServiceFetchTimeoutError(4500, 4500, 'fetch_headers')
    );
    await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      failure: { reason: 'read_deadline', stage: 'fetch_headers' },
    });
  });

  it('blames the operation, not the fetch, when the credential spends the whole budget', async () => {
    jest.useFakeTimers();
    try {
      // The credential resolves, but the read deadline has already passed: no
      // fetch is dispatched, so the timeout belongs to the operation.
      mockBoundedToken.mockImplementationOnce(async () => {
        jest.setSystemTime(Date.now() + 5000);
        return 'test-token';
      });
      await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        failure: { reason: 'read_deadline', stage: 'operation' },
      });
      expect(mockFetchWithinBudget).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('classifies retryable credential mint unavailability as credential_unavailable', async () => {
    mockBoundedToken.mockRejectedValueOnce(
      new ServiceSenderCredentialError({ kind: 'unavailable', reason: 'mint_failed' })
    );
    await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      failure: { reason: 'credential_unavailable', stage: 'operation' },
      cause: expect.objectContaining({ name: 'ServiceSenderCredentialError' }),
    });
    expect(mockFetchWithinBudget).not.toHaveBeenCalled();
  });

  it('classifies retryable secret unavailability in the cause chain as credential_unavailable', async () => {
    const secretError = Object.assign(new Error('STS did not return a usable bundle'), {
      name: 'SecretUnavailableError',
      retryable: true,
    });
    mockBoundedToken.mockRejectedValueOnce(
      new Error('request setup failed', { cause: secretError })
    );
    await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      failure: { reason: 'credential_unavailable', stage: 'operation' },
    });
  });

  it.each([
    [
      'refused credential',
      new ServiceSenderCredentialError({ kind: 'refused', reason: 'scope_denied' }),
    ],
    [
      'non-retryable secret',
      Object.assign(new Error('Secret is missing'), {
        name: 'SecretUnavailableError',
        retryable: false,
      }),
    ],
    ['unexpected error', new Error('unexpected setup failure')],
  ])('keeps %s as credential_failure', async (_label, error) => {
    mockBoundedToken.mockRejectedValueOnce(error);
    await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      failure: { reason: 'credential_failure', stage: 'operation' },
    });
  });

  it('keeps a stalled response body retryable at the existing deadline', async () => {
    jest.useFakeTimers();
    try {
      mockFetchWithinBudget.mockResolvedValueOnce(
        new Response(new ReadableStream(), { status: 200 })
      );
      const assertion = expect(listActiveSessions(completeRead)).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        failure: { reason: 'read_deadline', stage: 'response_body', upstreamStatus: 200 },
      });
      await jest.advanceTimersByTimeAsync(4500);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['invalid_json', 'not JSON'],
    ['invalid_schema', '{"sessions":[{}]}'],
    ['invalid_schema', '{}'],
  ])('rejects %s with an allowlisted reason', async (reason, body) => {
    mockFetchWithinBudget.mockResolvedValueOnce(new Response(body));
    await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
      cause: undefined,
      failure: { reason, stage: 'response_body', upstreamStatus: 200 },
    });
  });

  it('keeps a rejected fetch distinct from invalid JSON', async () => {
    mockFetchWithinBudget.mockRejectedValueOnce(new TypeError('connection failed'));
    await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
      failure: { reason: 'transport_failure', stage: 'fetch_headers' },
    });
  });

  it('keeps a broken response stream distinct from invalid JSON', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new TypeError('connection failed'));
      },
    });
    mockFetchWithinBudget.mockResolvedValueOnce(new Response(body));
    await expect(listActiveSessions(completeRead)).rejects.toMatchObject({
      failure: { reason: 'transport_failure', stage: 'response_body', upstreamStatus: 200 },
    });
  });

  it('reports a non-OK status as unavailable, logging the status line only', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = listActiveSessions({
      userId: 'user-1',
      organizationId: undefined,
      includeCloudAgentSessions: false,
    });

    await expect(result).rejects.toMatchObject(unavailable);
    expect(warn).toHaveBeenCalledTimes(1);
    const call = warn.mock.calls[0];
    expect(call).toHaveLength(1);
    expect(call[0]).toBe('[active-sessions] fetch failed: 503 Service Unavailable');
    expect(bodyText).not.toHaveBeenCalled();
    expect(cancelBody).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('keeps a filtered read retryable when only an unrelated cloud row survived a failed worker', async () => {
    const cloudRow = {
      session_id: 'unrelated-cloud-session',
      cloud_agent_worktree_id: null,
      created_on_platform: 'cloud',
      created_at: '2026-12-25T00:00:00.000Z',
      updated_at: '2026-12-25T00:00:00.000Z',
      status: 'busy',
      title: 'Unrelated cloud session',
      organization_id: null,
      git_url: null,
      git_branch: null,
      last_activity_at: null,
      status_updated_at: null,
      total_cost_microdollars: null,
      cloud_agent_session_id: 'workspace-unrelated',
      run_open: true,
      session_pr_platform: null,
      session_pr_url: null,
      session_pr_number: null,
      session_pr_verified_at: null,
      pr_url: null,
      pr_number: null,
      pr_state: null,
      pr_title: null,
      pr_head_sha: null,
      pr_last_synced_at: null,
      pr_review_decision: null,
      review_decision_pending: null,
      pr_from_workspace: null,
    };
    const chain = {
      from: jest.fn((): unknown => chain),
      leftJoin: jest.fn((): unknown => chain),
      leftJoinLateral: jest.fn((): unknown => chain),
      where: jest.fn((): unknown => chain),
      orderBy: jest.fn((): unknown => chain),
      limit: jest.fn(async () => [cloudRow]),
    };
    mockDbSelect.mockReturnValueOnce(chain);

    await expect(
      listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: true,
        sessionId: 'requested-session',
      })
    ).rejects.toMatchObject(unavailable);

    expect(mockDbSelect).toHaveBeenCalledTimes(1);
  });

  it('reports a transport failure as unavailable', async () => {
    mockFetchWithinBudget.mockImplementation(() => Promise.reject(new Error('socket hang up')));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = listActiveSessions({
      userId: 'user-1',
      organizationId: undefined,
      includeCloudAgentSessions: false,
    });

    await expect(result).rejects.toMatchObject(unavailable);
    expect(warn).toHaveBeenCalledTimes(1);
    const call = warn.mock.calls[0];
    expect(call[0]).toBe('[active-sessions] error:');
    expect(call[1]).toBeInstanceOf(Error);
    expect((call[1] as Error).message).toBe('socket hang up');
    warn.mockRestore();
  });
});
