/**
 * @jest-environment node
 *
 * Every phase of an active-sessions answer shares one budget. A Postgres read
 * that never settles used to hold the whole request open past the point where
 * the caller could still use the answer, and the request then died without a
 * response body. The answer must instead degrade to what it already has.
 */
/* eslint-disable import/first -- the fakes must be installed before the module under test loads */

const liveSessions = [{ id: 'live-1', status: 'busy', title: 'Live', connectionId: 'cli' }];

/**
 * The answer's own budget (`ACTIVE_SESSIONS_LIST_BUDGET_MS` in the module under
 * test). Restated here so the boundary assertions below read as the time the
 * caller actually waits.
 */
const ANSWER_BUDGET_MS = 7_000;

/**
 * The session-ingest read's share of that budget
 * (`SESSION_INGEST_READ_BUDGET_MS` in the module under test), which covers the
 * response body as well as the headers.
 */
const READ_BUDGET_MS = 4_500;

const limitCalls = jest.fn();

/** Organization the filtered caller asks for; both fixture rows belong to it. */
const ORGANIZATION_ID = '123e4567-e89b-42d3-a456-426614174000';

/** One enriched `cli_sessions_v2` row for the heartbeat `live-1`. */
function enrichmentRow(): Record<string, unknown> {
  return {
    session_id: 'live-1',
    created_on_platform: 'cli',
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:05:00.000Z',
    status: null,
    title: null,
    organization_id: ORGANIZATION_ID,
    organization_is_accessible: true,
    git_url: null,
    last_activity_at: null,
    status_updated_at: null,
    total_cost_microdollars: null,
  };
}

/** One live cloud-agent candidate the answer merges after the heartbeat rows. */
function cloudCandidateRow(): Record<string, unknown> {
  return {
    session_id: 'cloud-1',
    created_on_platform: 'cloud',
    created_at: '2026-11-01T00:10:00.000Z',
    updated_at: '2026-11-01T00:20:00.000Z',
    status: 'busy',
    title: 'Cloud',
    organization_id: ORGANIZATION_ID,
    git_url: null,
    git_branch: null,
    last_activity_at: null,
    status_updated_at: null,
    total_cost_microdollars: null,
    cloud_agent_session_id: 'cas-1',
    run_open: true,
  };
}

/**
 * One fake Drizzle select chain. `rows` resolves the terminal await, `'stall'`
 * never settles, and `'fail'` rejects, so one phase can be stalled while the
 * other still settles. Every builder method — `orderBy`/`limit` included, as the
 * cloud query ends with them — returns the same thenable. `resolveAfterMs`
 * makes the read slow instead of instant, for tests that need one phase to
 * consume part of the answer's budget; fake timers drive that delay, so no
 * test waits on the real clock.
 */
function fakeQuery(outcome: unknown[] | 'stall' | 'fail', resolveAfterMs = 0): unknown {
  const query: Record<string, unknown> = {
    from: () => query,
    leftJoin: () => query,
    leftJoinLateral: () => query,
    where: () => query,
    orderBy: () => query,
    limit: () => {
      limitCalls();
      return query;
    },
  };
  query.then = (resolve: (value: unknown[]) => void, reject: (error: unknown) => void): void => {
    if (outcome === 'stall') return;
    if (outcome === 'fail') {
      reject(new Error('Failed query: select ... params: user-1,ses_private'));
      return;
    }
    if (resolveAfterMs > 0) {
      setTimeout(() => resolve(outcome), resolveAfterMs);
      return;
    }
    resolve(outcome);
  };
  return query;
}

const selectMock = jest.fn((_fields: Record<string, unknown>): unknown => fakeQuery('stall'));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return { select: selectMock };
  },
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: 'https://session-ingest.test',
}));

const hostedState = { configured: false };
jest.mock('@/lib/cloud-agent/session-sync-summaries', () => ({
  hostedSummariesConfigured: () => hostedState.configured,
}));

const readHostedSessionCandidates = jest.fn();
jest.mock('@/lib/cloud-agent/hosted-session-rows', () => ({
  readHostedSessionCandidates: (...args: Parameters<typeof readHostedSessionCandidates>) =>
    readHostedSessionCandidates(...args),
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: () => 'test-token',
}));

jest.mock('@/lib/session-ingest-web-request', () => ({
  assertSessionIngestWebDestination: () => {},
  sessionIngestWebRequest: async (path: string) => ({
    url: `https://session-ingest.test${path}`,
    init: {
      headers: {
        Authorization: 'Bearer test-token',
        'x-kilo-service-authorization': 'Bearer fixture-sts-service',
      },
      redirect: 'error' as const,
    },
  }),
}));

const workerAnswer = () => ({ ok: true, json: async () => ({ sessions: liveSessions }) });
const mockFetchWithinBudget = jest.fn(async (_url: string, _init?: RequestInit, _deps?: object) =>
  workerAnswer()
);

jest.mock('@/lib/bounded-service-fetch', () => ({
  // The real body reader stays in place: the answer must bound the body read
  // as well as the fetch, so the tests drive it through the real helper.
  ...jest.requireActual('@/lib/bounded-service-fetch'),
  fetchWithinBudget: (url: string, init?: RequestInit, deps?: object) =>
    mockFetchWithinBudget(url, init, deps),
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
import { isAnswerBudgetError } from '@kilocode/web-shared/lib/observability/answer-budget-error';

/**
 * The answer-budget expiry logged by the module under test, parsed from the one
 * JSON line it writes. Reads the mock's calls so a test can assert both the
 * format Axiom indexes and the phase it names. Exactly one line must match: a
 * second line for one expiry would inflate the Axiom count that replaces the
 * Sentry event, so a duplicate fails here.
 */
function loggedBudgetEvent(warn: jest.SpyInstance): unknown {
  const lines = warn.mock.calls
    .map(call => call[0])
    .filter(
      (value): value is string =>
        typeof value === 'string' && value.includes('active_sessions_list_budget_exhausted')
    );
  const [line] = lines;
  if (line === undefined || lines.length > 1) {
    throw new Error(`the answer-budget expiry logged ${lines.length} events, expected exactly one`);
  }
  return JSON.parse(line);
}

/**
 * Resolves once the answer settles, and says whether it had by then. A phase
 * that no budget bounds would leave this pending until the test times out,
 * which is the failure this file exists to catch.
 */
function trackSettled(pending: Promise<unknown>): { settled: () => boolean } {
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  return { settled: () => settled };
}

beforeEach(() => {
  selectMock.mockReset();
  selectMock.mockImplementation(() => fakeQuery('stall'));
  hostedState.configured = false;
  readHostedSessionCandidates.mockReset();
  limitCalls.mockClear();
  mockFetchWithinBudget.mockClear();
});

/** Dispatch a fake by the selected projection rather than call order. */
function selectByProjection(
  cloud: () => unknown,
  enrichment: () => unknown
): (fields: Record<string, unknown>) => unknown {
  return fields => ('run_open' in fields ? cloud() : enrichment());
}

function readFailureLine(read: 'enrichment' | 'cloud_candidates'): string {
  return JSON.stringify({
    event: 'active_sessions_db_read_failed',
    read,
    reason: 'budget_exhausted',
  });
}

describe('listActiveSessions budgets', () => {
  it('never logs the parameters of a failed read', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    selectMock.mockImplementation(
      selectByProjection(
        () => fakeQuery('fail'),
        () => fakeQuery('fail')
      )
    );
    try {
      await expect(
        listActiveSessions({
          userId: 'user-1',
          organizationId: undefined,
          includeCloudAgentSessions: true,
        })
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      const logged = warn.mock.calls.map(call => call.map(String).join(' ')).join('\n');
      expect(logged).toContain('active_sessions_db_read_failed');
      expect(logged).not.toContain('params');
    } finally {
      warn.mockRestore();
    }
  });

  it('fails closed instead of returning unenriched rows when an unfiltered enrichment read stalls', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: false,
      });
      const rejection = pending.catch((error: unknown) => error);
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(ANSWER_BUDGET_MS - 1);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const error = await rejection;
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Active sessions took too long to resolve',
      });
      expect(isAnswerBudgetError(error)).toBe(true);
      expect(warn).toHaveBeenCalledWith(readFailureLine('enrichment'));
      expect(loggedBudgetEvent(warn)).toEqual({
        event: 'active_sessions_list_budget_exhausted',
        phase: 'enrichment',
        budget: 'active_sessions_list',
      });
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('answers the rows it has when the cloud-candidate read never settles', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // The enrichment read answers first, so the only phase left to end is
      // the cloud read's own stall. Its chain ends with `orderBy`/`limit`,
      // which is also what makes this the regression for a chain that threw
      // instead of waiting.
      selectMock.mockImplementation(
        selectByProjection(
          () => fakeQuery('stall'),
          () => fakeQuery([enrichmentRow()])
        )
      );

      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: true,
      });
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(ANSWER_BUDGET_MS - 1);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({
        sessions: [expect.objectContaining({ id: 'live-1', connectionId: 'cli' })],
      });
      expect(limitCalls).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(readFailureLine('cloud_candidates'));
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('gives the cloud read its own time when the enrichment read is slow but inside the budget', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      // The enrichment read spends 6,500 ms of the 7,000 ms answer budget and
      // the cloud read answers in 1,500 ms. Read one after the other, the cloud
      // read would only have the 500 ms the enrichment left, expire before its
      // (fast) query answered, and degrade an organization-filtered answer to
      // SERVICE_UNAVAILABLE. Started together, both fit.
      const ENRICHMENT_DELAY_MS = 6_500;
      const CLOUD_DELAY_MS = 1_500;
      selectMock.mockImplementation(
        selectByProjection(
          () => fakeQuery([cloudCandidateRow()], CLOUD_DELAY_MS),
          () => fakeQuery([enrichmentRow()], ENRICHMENT_DELAY_MS)
        )
      );

      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: ORGANIZATION_ID,
        includeCloudAgentSessions: true,
      });
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(ENRICHMENT_DELAY_MS - 1);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const { sessions } = await pending;
      expect(sessions.map(session => session.id)).toEqual(['live-1', 'cloud-1']);
      expect(sessions[0]).toMatchObject({ organizationId: ORGANIZATION_ID, title: 'Live' });
      expect(sessions[1]).toMatchObject({ connectionId: 'cloud-agent', status: 'busy' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('answers a worker read whose body never arrives as retryable', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // Headers arrived, the body never does. The read's own budget must end
      // the wait, or this answer hangs past the point the caller can use it.
      mockFetchWithinBudget.mockResolvedValueOnce({
        ok: true,
        json: () => new Promise<never>(() => {}),
      });
      selectMock.mockImplementation(() => fakeQuery([]));

      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: true,
      });
      const assertion = expect(pending).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session ingest is unavailable',
      });
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(READ_BUDGET_MS - 1);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await assertion;
      expect(warn).toHaveBeenCalledWith({
        event: 'active_sessions_list_timeout',
        stage: 'response_body',
        budget: 'session_ingest_active_sessions_read',
      });
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('caps a stalled enrichment read at an earlier caller deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const deadlineAt = Date.now() + 1_000;
      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: false,
        deadlineAt,
      });
      const rejection = pending.catch((error: unknown) => error);
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(999);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const error = await rejection;
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Active sessions took too long to resolve',
      });
      expect(isAnswerBudgetError(error)).toBe(true);
      expect(warn).toHaveBeenCalledWith(readFailureLine('enrichment'));
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('caps a stalled cloud-candidate read at an earlier caller deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      selectMock.mockImplementation(
        selectByProjection(
          () => fakeQuery('stall'),
          () => fakeQuery([enrichmentRow()])
        )
      );
      const deadlineAt = Date.now() + 1_000;
      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: true,
        deadlineAt,
      });
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(999);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({
        sessions: [expect.objectContaining({ id: 'live-1', connectionId: 'cli' })],
      });
      expect(warn).toHaveBeenCalledWith(readFailureLine('cloud_candidates'));
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('fails an organization-filtered merge at an earlier caller deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const deadlineAt = Date.now() + 1_000;
      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: ORGANIZATION_ID,
        includeCloudAgentSessions: false,
        deadlineAt,
      });
      const rejection = pending.catch((error: unknown) => error);
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(999);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const error = await rejection;
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Active sessions took too long to resolve',
      });
      expect(isAnswerBudgetError(error)).toBe(true);
      expect(loggedBudgetEvent(warn)).toEqual({
        event: 'active_sessions_list_budget_exhausted',
        phase: 'enrichment',
        budget: 'active_sessions_list',
      });
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('does not extend the merge budget for a later caller deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: false,
        deadlineAt: Date.now() + 60_000,
      });
      const rejection = pending.catch((error: unknown) => error);
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(ANSWER_BUDGET_MS - 1);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const error = await rejection;
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Active sessions took too long to resolve',
      });
      expect(isAnswerBudgetError(error)).toBe(true);
      expect(loggedBudgetEvent(warn)).toEqual({
        event: 'active_sessions_list_budget_exhausted',
        phase: 'enrichment',
        budget: 'active_sessions_list',
      });
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('rejects an already-elapsed caller deadline without dispatching merge queries', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const deadlineAt = Date.now();
      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: ORGANIZATION_ID,
        includeCloudAgentSessions: true,
        deadlineAt,
      });
      const rejection = pending.catch((error: unknown) => error);

      const error = await rejection;
      expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(isAnswerBudgetError(error)).toBe(true);
      expect(selectMock).not.toHaveBeenCalled();
      expect(loggedBudgetEvent(warn)).toEqual({
        event: 'active_sessions_list_budget_exhausted',
        phase: 'cloud_candidates',
        budget: 'active_sessions_list',
      });
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('caps the session-ingest read at an earlier caller deadline', async () => {
    selectMock.mockImplementation(() => fakeQuery([]));
    const deadlineAt = Date.now() + 1_000;

    await listActiveSessions({
      userId: 'user-1',
      organizationId: undefined,
      includeCloudAgentSessions: false,
      deadlineAt,
    });

    const deps = mockFetchWithinBudget.mock.calls[0]?.[2] as { budgetMs?: number } | undefined;
    expect(deps?.budgetMs).toBeGreaterThan(0);
    expect(deps?.budgetMs).toBeLessThanOrEqual(1_000);
  });

  it('gives the body only what the headers left of the read budget', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // Headers land 3,000 ms in, the body never does. The read must still end
      // the answer inside the read budget measured from the request, so the
      // boundary below is 4,500 ms and not 7,500: a body that took a fresh
      // READ_BUDGET_MS of its own would answer 3,000 ms after the headers.
      const HEADER_DELAY_MS = 3_000;
      mockFetchWithinBudget.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, HEADER_DELAY_MS));
        return { ok: true, json: () => new Promise<never>(() => {}) };
      });
      selectMock.mockImplementation(() => fakeQuery([]));

      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: true,
      });
      const assertion = expect(pending).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session ingest is unavailable',
      });
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(READ_BUDGET_MS - 1);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await assertion;
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('reports a stalled merge as retryable for an organization-filtered caller', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: '123e4567-e89b-42d3-a456-426614174000',
        includeCloudAgentSessions: false,
      });
      const rejection = pending.catch((error: unknown) => error);
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(ANSWER_BUDGET_MS - 1);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const error = await rejection;
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Active sessions took too long to resolve',
      });
      // The cause is what Sentry matches to suppress the event. A hand-made
      // error in the Sentry test would keep passing if this name drifted, so
      // the real thrown error is checked here.
      expect(isAnswerBudgetError(error)).toBe(true);
      // The countable record of the retryable expiry names which read spent
      // the budget. Sentry drops this class through the shared answer-budget
      // contract, so this line is its only count.
      expect(loggedBudgetEvent(warn)).toEqual({
        event: 'active_sessions_list_budget_exhausted',
        phase: 'enrichment',
        budget: 'active_sessions_list',
      });
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('names the cloud-candidate phase when that read spends the answer budget', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // The enrichment read answers at once; the cloud read never does, so the
      // expiry belongs to the second phase the filtered caller needs.
      selectMock.mockImplementation(
        selectByProjection(
          () => fakeQuery('stall'),
          () => fakeQuery([enrichmentRow()])
        )
      );

      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: ORGANIZATION_ID,
        includeCloudAgentSessions: true,
      });
      const rejection = pending.catch((error: unknown) => error);

      await jest.advanceTimersByTimeAsync(ANSWER_BUDGET_MS);
      const error = await rejection;
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Active sessions took too long to resolve',
      });
      expect(isAnswerBudgetError(error)).toBe(true);
      expect(loggedBudgetEvent(warn)).toEqual({
        event: 'active_sessions_list_budget_exhausted',
        phase: 'cloud_candidates',
        budget: 'active_sessions_list',
      });
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('overlaps ingest with cloud candidates inside the caller deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const INGEST_DELAY_MS = 700;
      const CLOUD_DELAY_MS = 600;
      const ENRICHMENT_DELAY_MS = 100;
      mockFetchWithinBudget.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, INGEST_DELAY_MS));
        return workerAnswer();
      });
      selectMock.mockImplementation(
        selectByProjection(
          () => fakeQuery([cloudCandidateRow()], CLOUD_DELAY_MS),
          () => fakeQuery([enrichmentRow()], ENRICHMENT_DELAY_MS)
        )
      );

      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: ORGANIZATION_ID,
        includeCloudAgentSessions: true,
        deadlineAt: Date.now() + 1_000,
      });
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(799);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      expect(settled()).toBe(true);
      const { sessions } = await pending;
      expect(sessions.map(session => session.id)).toEqual(['live-1', 'cloud-1']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('overlaps hosted candidates with ingest', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const NOW = Date.now();
      hostedState.configured = true;
      readHostedSessionCandidates.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 600));
        return {
          ok: true,
          candidates: [
            {
              summary: {
                sessionID: 'ses_hosted_overlap',
                tenant: { type: 'user', id: 'user-1' },
                title: 'Hosted overlap',
                status: 'busy',
                statusUpdatedAt: NOW - 1_000,
                createdAt: NOW - 60_000,
                updatedAt: NOW - 1_000,
                lastActivityAt: NOW - 1_000,
                cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
                createdOnPlatform: 'cloud-agent-web',
              },
              worktreeId: null,
              gitUrl: null,
              gitBranch: null,
              run: undefined,
              pr: null,
            },
          ],
        };
      });
      mockFetchWithinBudget.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 700));
        return { ok: true, json: async () => ({ sessions: [] }) };
      });
      selectMock.mockImplementation(() => fakeQuery([]));

      const pending = listActiveSessions({
        userId: 'user-1',
        organizationId: null,
        includeCloudAgentSessions: true,
        requireCompleteSnapshot: true,
        deadlineAt: Date.now() + 1_000,
      });
      const { settled } = trackSettled(pending);

      await jest.advanceTimersByTimeAsync(699);
      expect(settled()).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      expect(settled()).toBe(true);
      const { sessions } = await pending;
      expect(sessions.map(session => session.id)).toEqual(['ses_hosted_overlap']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports ingest failure without waiting for speculative candidates', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      hostedState.configured = true;
      readHostedSessionCandidates.mockReturnValueOnce(new Promise<never>(() => {}));
      selectMock.mockImplementation(() => fakeQuery('stall'));
      mockFetchWithinBudget.mockResolvedValueOnce(new Response('not json', { status: 200 }));

      await expect(
        listActiveSessions({
          userId: 'user-1',
          organizationId: null,
          includeCloudAgentSessions: true,
          requireCompleteSnapshot: true,
        })
      ).rejects.toMatchObject({
        failure: { reason: 'invalid_json', stage: 'response_body', upstreamStatus: 200 },
      });

      expect(selectMock).toHaveBeenCalled();
      expect(readHostedSessionCandidates).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });
});
