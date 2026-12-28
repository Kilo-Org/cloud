import type { SessionSummary } from '@kilocode/worker-utils/session-sync-internal-contract';
import type * as SessionSyncInternalClientModule from '@kilocode/worker-utils/session-sync-internal-client';
import type * as ServiceSenderAuthModule from '@kilocode/web-shared/lib/service-sender-auth';

const mockServiceSenderHeaders = jest.fn();
const mockClientTimeouts: Array<number | undefined> = [];

jest.mock('@/lib/web-config.server', () => ({
  SESSION_SYNC_WORKER_URL: 'http://127.0.0.1:11917',
}));

jest.mock('@kilocode/worker-utils/session-sync-internal-client', () => {
  const actual = jest.requireActual<typeof SessionSyncInternalClientModule>(
    '@kilocode/worker-utils/session-sync-internal-client'
  );
  return {
    ...actual,
    createSessionSyncInternalClient: (
      config: Parameters<typeof actual.createSessionSyncInternalClient>[0]
    ) => {
      mockClientTimeouts.push(config.timeoutMs);
      return actual.createSessionSyncInternalClient(config);
    },
  };
});

jest.mock('@kilocode/web-shared/lib/service-sender-auth', () => {
  const actual = jest.requireActual<typeof ServiceSenderAuthModule>(
    '@kilocode/web-shared/lib/service-sender-auth'
  );
  return {
    ...actual,
    serviceSenderHeaders: (...args: unknown[]) => mockServiceSenderHeaders(...args),
  };
});

import { ServiceSenderCredentialError } from '@kilocode/web-shared/lib/service-sender-auth';
import {
  collectSessionSummaryPages,
  getHostedSessionSummaries,
  isRetryableSummaryFailure,
  listHostedSessionSummaries,
  lookupHostedSessionSummary,
  withTransientSummaryRetry,
  type HostedListPage,
  type HostedSummaryFailureReason,
  type HostedSummaryRead,
} from './session-sync-summaries';

function summary(sessionID: string): SessionSummary {
  return {
    sessionID,
    tenant: { type: 'user', id: 'user-1' },
    title: `title ${sessionID}`,
    status: 'idle',
    statusUpdatedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    cloudAgentSessionId: `workspace-${sessionID}`,
    createdOnPlatform: 'cloud-agent-web',
  };
}

describe('collectSessionSummaryPages', () => {
  it('follows nextCursor so a match on a later page is not dropped', async () => {
    const pages: HostedListPage[] = [
      { summaries: [summary('ses_aaaaaaaaaaaaaaaaaaaaaaaaaa')], nextCursor: 'page-2' },
      { summaries: [summary('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb')], nextCursor: null },
    ];
    const fetchPage = jest.fn(
      async (cursor: string | undefined): Promise<HostedSummaryRead<HostedListPage>> => ({
        ok: true,
        value: pages[cursor === 'page-2' ? 1 : 0] as HostedListPage,
      })
    );

    const result = await collectSessionSummaryPages(fetchPage);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected summaries');
    expect(result.value.map(entry => entry.sessionID)).toEqual([
      'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
    ]);
    expect(fetchPage.mock.calls.map(call => call[0])).toEqual([undefined, 'page-2']);
  });

  it('deduplicates a session the index answers on two pages', async () => {
    const duplicate = summary('ses_aaaaaaaaaaaaaaaaaaaaaaaaaa');
    const fetchPage = jest
      .fn<Promise<HostedSummaryRead<HostedListPage>>, [string | undefined]>()
      .mockResolvedValueOnce({ ok: true, value: { summaries: [duplicate], nextCursor: 'next' } })
      .mockResolvedValueOnce({ ok: true, value: { summaries: [duplicate], nextCursor: null } });

    const result = await collectSessionSummaryPages(fetchPage);
    expect(result.ok && result.value).toHaveLength(1);
  });

  it('fails the read when a page fails instead of returning a partial list', async () => {
    const fetchPage = jest
      .fn<Promise<HostedSummaryRead<HostedListPage>>, [string | undefined]>()
      .mockResolvedValueOnce({
        ok: true,
        value: { summaries: [summary('ses_aaaaaaaaaaaaaaaaaaaaaaaaaa')], nextCursor: 'next' },
      })
      .mockResolvedValueOnce({ ok: false, failure: { reason: 'timeout', status: null } });

    const result = await collectSessionSummaryPages(fetchPage);
    expect(result).toEqual({ ok: false, failure: { reason: 'timeout', status: null } });
  });

  it('bounds a runaway page sequence', async () => {
    const fetchPage = jest.fn(async (): Promise<HostedSummaryRead<HostedListPage>> => ({
      ok: true,
      value: {
        summaries: [summary(`ses_${String(Math.random()).slice(2, 28)}`)],
        nextCursor: 'more',
      },
    }));

    const result = await collectSessionSummaryPages(fetchPage, { maxPages: 3 });
    expect(result.ok && result.value).toHaveLength(3);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });
});

type RetryExecuteResult =
  | { ok: true; value: string }
  | { ok: false; status: number | null; code: string; message: string };

describe('withTransientSummaryRetry', () => {
  it('retries once after a transient 500 or transport error and returns the recovered value', async () => {
    const sleep = jest.fn(async (_ms: number) => undefined);
    const execute = jest
      .fn<Promise<RetryExecuteResult>, [number]>()
      .mockResolvedValueOnce({ ok: false, status: 500, code: 'http_error', message: 'boom' })
      .mockResolvedValueOnce({ ok: true, value: 'recovered' });

    const result = await withTransientSummaryRetry(execute, { retryDelayMs: 50, sleep });

    expect(result).toEqual({ ok: true, value: 'recovered' });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(50);
  });

  it('retries once after a transport error and surfaces the second failure when still broken', async () => {
    const sleep = jest.fn(async (_ms: number) => undefined);
    const execute = jest
      .fn<Promise<RetryExecuteResult>, [number]>()
      .mockResolvedValueOnce({ ok: false, status: null, code: 'transport_error', message: 'reset' })
      .mockResolvedValueOnce({ ok: false, status: 503, code: 'http_error', message: 'busy' });

    const result = await withTransientSummaryRetry(execute, { retryDelayMs: 25, sleep });

    expect(result).toEqual({ ok: false, failure: { reason: 'http_error', status: 503 } });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 4xx rejection', async () => {
    const sleep = jest.fn(async (_ms: number) => undefined);
    const execute = jest
      .fn<Promise<RetryExecuteResult>, [number]>()
      .mockResolvedValueOnce({ ok: false, status: 403, code: 'forbidden', message: 'denied' });

    const result = await withTransientSummaryRetry(execute, { retryDelayMs: 50, sleep });

    expect(result).toEqual({ ok: false, failure: { reason: 'rejected', status: 403 } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('caps per-attempt timeout to deadlineAt and skips retry when budget is nearly exhausted', async () => {
    let clock = 1_000;
    const sleep = jest.fn(async (ms: number) => {
      clock += ms;
    });
    const timeouts: number[] = [];
    const execute = jest.fn(async (timeoutMs: number) => {
      timeouts.push(timeoutMs);
      clock += 750;
      return { ok: false as const, status: 500, code: 'http_error', message: 'boom' };
    });

    const result = await withTransientSummaryRetry(execute, {
      deadlineAt: 2_000,
      maxTimeoutMs: 5_000,
      retryDelayMs: 100,
      sleep,
      now: () => clock,
    });

    expect(result).toEqual({ ok: false, failure: { reason: 'http_error', status: 500 } });
    expect(timeouts).toEqual([1_000]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('bounds both attempts to one default deadline when deadlineAt is omitted', async () => {
    let clock = 10_000;
    const sleep = jest.fn(async (ms: number) => {
      clock += ms;
    });
    const timeouts: number[] = [];
    const execute = jest.fn(async (timeoutMs: number) => {
      timeouts.push(timeoutMs);
      clock += timeoutMs;
      return { ok: false as const, status: null, code: 'timeout', message: 'timed out' };
    });

    const result = await withTransientSummaryRetry(execute, {
      maxTimeoutMs: 5_000,
      retryDelayMs: 100,
      sleep,
      now: () => clock,
    });

    expect(result).toEqual({ ok: false, failure: { reason: 'timeout', status: null } });
    expect(timeouts).toEqual([5_000]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('spends only the remaining default budget on retry after a fast failure', async () => {
    let clock = 10_000;
    const sleep = jest.fn(async (ms: number) => {
      clock += ms;
    });
    const timeouts: number[] = [];
    const execute = jest.fn(async (timeoutMs: number) => {
      timeouts.push(timeoutMs);
      clock += 200;
      return timeouts.length === 1
        ? { ok: false as const, status: null, code: 'transport_error', message: 'reset' }
        : { ok: true as const, value: 'ok' };
    });

    const result = await withTransientSummaryRetry(execute, {
      maxTimeoutMs: 5_000,
      retryDelayMs: 100,
      sleep,
      now: () => clock,
    });

    expect(result).toEqual({ ok: true, value: 'ok' });
    expect(timeouts).toEqual([5_000, 4_700]);
    expect(sleep).toHaveBeenCalledWith(100);
  });

  it('does not retry an invalid_response on HTTP 200 and preserves invalid_response reason', async () => {
    const sleep = jest.fn(async (_ms: number) => undefined);
    const execute = jest
      .fn<Promise<RetryExecuteResult>, [number]>()
      .mockResolvedValueOnce({ ok: false, status: 200, code: 'invalid_response', message: 'bad' });

    const result = await withTransientSummaryRetry(execute, { retryDelayMs: 50, sleep });

    expect(result).toEqual({ ok: false, failure: { reason: 'invalid_response', status: 200 } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('isRetryableSummaryFailure', () => {
  it.each<{ reason: HostedSummaryFailureReason; status: number | null; expected: boolean }>([
    { reason: 'credential_unavailable', status: null, expected: true },
    { reason: 'transport_error', status: null, expected: true },
    { reason: 'timeout', status: null, expected: true },
    { reason: 'http_error', status: null, expected: true },
    { reason: 'http_error', status: 500, expected: true },
    { reason: 'http_error', status: 503, expected: true },
    { reason: 'http_error', status: 400, expected: false },
    { reason: 'http_error', status: 403, expected: false },
    { reason: 'http_error', status: 499, expected: false },
    { reason: 'unconfigured', status: null, expected: false },
    { reason: 'sender_refused', status: null, expected: false },
    { reason: 'invalid_response', status: 200, expected: false },
    { reason: 'rejected', status: 403, expected: false },
  ])('classifies $reason ($status) as retryable=$expected', ({ reason, status, expected }) => {
    expect(isRetryableSummaryFailure({ reason, status })).toBe(expected);
  });
});

describe('listHostedSessionSummaries credential classification', () => {
  const originalVercelEnv = process.env.VERCEL_ENV;
  const originalVercelTargetEnv = process.env.VERCEL_TARGET_ENV;

  beforeEach(() => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
  });

  afterEach(() => {
    if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalVercelEnv;
    if (originalVercelTargetEnv === undefined) delete process.env.VERCEL_TARGET_ENV;
    else process.env.VERCEL_TARGET_ENV = originalVercelTargetEnv;
    mockServiceSenderHeaders.mockReset();
    jest.restoreAllMocks();
  });

  it('classifies a refused STS policy error as sender_refused instead of credential_unavailable', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockServiceSenderHeaders.mockRejectedValueOnce(
      new ServiceSenderCredentialError({ kind: 'refused', reason: 'scope_denied' })
    );

    const result = await listHostedSessionSummaries({
      userId: 'user-1',
      organizationId: null,
    });

    expect(mockServiceSenderHeaders).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: false,
      failure: { reason: 'sender_refused', status: null },
    });
  });

  it('classifies a transient STS mint outage as credential_unavailable', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockServiceSenderHeaders.mockRejectedValueOnce(
      new ServiceSenderCredentialError({ kind: 'unavailable', reason: 'mint_failed' })
    );

    const result = await listHostedSessionSummaries({
      userId: 'user-1',
      organizationId: null,
    });

    expect(mockServiceSenderHeaders).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: false,
      failure: { reason: 'credential_unavailable', status: null },
    });
  });
});

describe('lookupHostedSessionSummary', () => {
  const originalVercelEnv = process.env.VERCEL_ENV;
  const originalVercelTargetEnv = process.env.VERCEL_TARGET_ENV;

  beforeEach(() => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    mockServiceSenderHeaders.mockResolvedValue({ Authorization: 'Bearer test-token' });
  });

  afterEach(() => {
    if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalVercelEnv;
    if (originalVercelTargetEnv === undefined) delete process.env.VERCEL_TARGET_ENV;
    else process.env.VERCEL_TARGET_ENV = originalVercelTargetEnv;
    mockServiceSenderHeaders.mockReset();
    jest.restoreAllMocks();
  });

  it('answers a missing summary for an id outside the Session Sync id space without a read', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    const result = await lookupHostedSessionSummary(
      { userId: 'user-1', organizationId: null },
      { sessionId: 'workspace_11111111-1111-4111-8111-111111111111' }
    );

    expect(result).toEqual({ ok: true, value: null });
    expect(mockServiceSenderHeaders).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.parse(String(warnSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'session_sync_lookup_rejected',
      reason: 'session_id_outside_namespace',
      scope: 'personal',
    });
  });

  it('still reads the summary for a Session Sync id', async () => {
    const sessionID = 'ses_11111111111111111111111111';
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json(summary(sessionID)));

    const result = await lookupHostedSessionSummary(
      { userId: 'user-1', organizationId: null },
      { sessionId: sessionID }
    );

    expect(result.ok && result.value?.sessionID).toBe(sessionID);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('cumulative default deadlines across pages and chunks', () => {
  const originalVercelEnv = process.env.VERCEL_ENV;
  const originalVercelTargetEnv = process.env.VERCEL_TARGET_ENV;

  beforeEach(() => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    mockServiceSenderHeaders.mockResolvedValue({ Authorization: 'Bearer test-token' });
    mockClientTimeouts.length = 0;
  });

  afterEach(() => {
    if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalVercelEnv;
    if (originalVercelTargetEnv === undefined) delete process.env.VERCEL_TARGET_ENV;
    else process.env.VERCEL_TARGET_ENV = originalVercelTargetEnv;
    mockServiceSenderHeaders.mockReset();
    mockClientTimeouts.length = 0;
    jest.restoreAllMocks();
  });

  it('shares one default deadline across sequential list pages and stops when exhausted', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let clock = 10_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => {
        clock += 3_500;
        return Response.json({
          summaries: [summary('ses_aaaaaaaaaaaaaaaaaaaaaaaaaa')],
          nextCursor: 'page-2',
        });
      })
      .mockImplementationOnce(async () => {
        clock += 1_500;
        return Response.json({
          summaries: [summary('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb')],
          nextCursor: 'page-3',
        });
      });

    const result = await listHostedSessionSummaries({
      userId: 'user-1',
      organizationId: null,
    });

    expect(result).toEqual({ ok: false, failure: { reason: 'timeout', status: null } });
    // Page 1 gets the full 5s default; page 2 gets only the remaining 1.5s; page 3 never fetches.
    expect(mockClientTimeouts).toEqual([5_000, 1_500]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('shares one default deadline across sequential getHostedSessionSummaries chunk batches', async () => {
    let clock = 20_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    let calls = 0;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 4) clock += 3_800;
      return Response.json({ summaries: [] });
    });

    // 801 unique ids => 5 chunks (200 each + 1), split into 2 sequential batches of 4 and 1.
    const ids = Array.from({ length: 801 }, (_, i) => `ses_${String(i).padStart(26, '0')}`);
    const result = await getHostedSessionSummaries({ userId: 'user-1', organizationId: null }, ids);

    expect(result).toEqual({ ok: true, value: [] });
    // Batch 1 (4 chunks) starts with 5s; batch 2 (5th chunk) gets only the remaining 1.2s.
    expect(mockClientTimeouts).toEqual([5_000, 5_000, 5_000, 5_000, 1_200]);
  });
});
