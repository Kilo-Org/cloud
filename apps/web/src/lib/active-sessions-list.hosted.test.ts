/**
 * @jest-environment node
 *
 * The hosted phase of the active tray: Session Sync supplies the live chat, an unavailable read is
 * reported as an incomplete snapshot, and the log carries a fixed reason without the caught error.
 */
/* eslint-disable import/first -- the fakes must be installed before the module under test loads */

const readHostedSessionCandidates = jest.fn();
const hostedState = { configured: true };

jest.mock('./cloud-agent/session-sync-summaries', () => ({
  hostedSummariesConfigured: () => hostedState.configured,
}));

jest.mock('./cloud-agent/hosted-session-rows', () => ({
  readHostedSessionCandidates: (...args: Parameters<typeof readHostedSessionCandidates>) =>
    readHostedSessionCandidates(...args),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: undefined,
}));

const chain: Record<string, jest.Mock> = {
  from: jest.fn((): unknown => chain),
  leftJoin: jest.fn((): unknown => chain),
  leftJoinLateral: jest.fn((): unknown => chain),
  where: jest.fn((): unknown => chain),
  orderBy: jest.fn((): unknown => chain),
  limit: jest.fn(async () => []),
};
const dbMock = { select: jest.fn((): unknown => chain) };

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return dbMock;
  },
}));

jest.mock('@/lib/session-associated-pr', () => {
  const actual = jest.requireActual('@/lib/session-associated-pr');
  return { ...actual, formatAssociatedPr: () => null };
});

import { listActiveSessions } from './active-sessions-list';

const USER_ID = 'user-1';
const NOW = Date.now();

function candidate() {
  return {
    summary: {
      sessionID: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      tenant: { type: 'user', id: USER_ID },
      title: 'Hosted chat',
      status: 'busy',
      statusUpdatedAt: NOW - 1_000,
      createdAt: NOW - 60_000,
      updatedAt: NOW - 1_000,
      lastActivityAt: NOW - 1_000,
      cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      createdOnPlatform: 'cloud-agent-web',
    },
    worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
    gitUrl: null,
    gitBranch: null,
    run: undefined,
    pr: null,
  };
}

beforeEach(() => {
  readHostedSessionCandidates.mockReset();
  hostedState.configured = true;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('listActiveSessions hosted phase', () => {
  it('lists a hosted chat with its workspace id', async () => {
    readHostedSessionCandidates.mockResolvedValue({ ok: true, candidates: [candidate()] });

    const result = await listActiveSessions({
      userId: USER_ID,
      organizationId: null,
      includeCloudAgentSessions: true,
    });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      id: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      status: 'busy',
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    });
  });

  it('passes an earlier caller deadline to the hosted candidates read', async () => {
    readHostedSessionCandidates.mockResolvedValue({ ok: true, candidates: [] });
    const deadlineAt = Date.now() + 1_000;

    await listActiveSessions({
      userId: USER_ID,
      organizationId: null,
      includeCloudAgentSessions: true,
      deadlineAt,
    });

    expect(readHostedSessionCandidates).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ deadlineAt })
    );
  });

  it('caps a stalled hosted candidates read at an earlier caller deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      readHostedSessionCandidates.mockReturnValue(new Promise<never>(() => {}));
      const deadlineAt = Date.now() + 1_000;
      let settled = false;
      const pending = listActiveSessions({
        userId: USER_ID,
        organizationId: null,
        includeCloudAgentSessions: true,
        deadlineAt,
      });
      void pending.finally(() => {
        settled = true;
      });

      await jest.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ sessions: [] });
      const logged = (console.warn as jest.Mock).mock.calls.map(call => String(call[0])).join('\n');
      expect(logged).toContain('active_sessions_hosted_unavailable');
      expect(logged).toContain('budget_exhausted');
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips dispatching hosted candidates when the caller deadline has already elapsed', async () => {
    const deadlineAt = Date.now() - 1;

    await expect(
      listActiveSessions({
        userId: USER_ID,
        organizationId: null,
        includeCloudAgentSessions: true,
        deadlineAt,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    expect(readHostedSessionCandidates).not.toHaveBeenCalled();
  });

  it('skips the hosted phase when Session Sync is unconfigured', async () => {
    hostedState.configured = false;

    const result = await listActiveSessions({
      userId: USER_ID,
      organizationId: null,
      includeCloudAgentSessions: true,
    });

    expect(result.sessions).toEqual([]);
    expect(readHostedSessionCandidates).not.toHaveBeenCalled();
    const logged = (console.warn as jest.Mock).mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).not.toContain('active_sessions_hosted_unavailable');
  });

  it('degrades an unavailable hosted read with a fixed reason', async () => {
    readHostedSessionCandidates.mockResolvedValue({ ok: false, candidates: [] });

    const result = await listActiveSessions({
      userId: USER_ID,
      organizationId: null,
      includeCloudAgentSessions: true,
    });

    expect(result.sessions).toEqual([]);
    const logged = (console.warn as jest.Mock).mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).toContain('active_sessions_hosted_unavailable');
    expect(logged).toContain('summaries_unavailable');
    // The caught error never reaches the log, so a database message cannot leak identifiers.
    expect(logged).not.toContain('at ');
  });
});
