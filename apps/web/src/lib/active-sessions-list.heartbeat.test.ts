/**
 * @jest-environment node
 *
 * Heartbeat rows come from the worker without organization metadata. The
 * enrichment query must therefore decide access after fetching the row:
 * dropping the row while it is still live would leave the mapper to treat a
 * missing join as a personal session.
 */
/* eslint-disable import/first -- the fakes must be installed before the module under test loads */

const enrichmentRows = [
  {
    session_id: 'former-org',
    organization_id: 'org-former',
    organization_is_accessible: false,
  },
  {
    session_id: 'personal',
    organization_id: null,
    organization_is_accessible: true,
  },
  {
    session_id: 'active-org',
    organization_id: 'org-active',
    organization_is_accessible: true,
  },
].map(row => ({
  cloud_agent_session_id: null as string | null,
  created_on_platform: null,
  created_at: '2026-09-22T09:00:00.000Z',
  updated_at: '2026-09-22T09:30:00.000Z',
  status: 'busy',
  title: `Title ${row.session_id}`,
  git_url: null,
  last_activity_at: null,
  status_updated_at: null as string | null,
  total_cost_microdollars: null,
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
  ...row,
}));

const liveSessions = ['former-org', 'personal', 'active-org', 'unattributed'].map(id => ({
  id,
  status: 'busy',
  title: `Live ${id}`,
  connectionId: 'cli',
}));

const where = jest.fn(async () => enrichmentRows);
const chain = {
  from: jest.fn((): unknown => chain),
  leftJoin: jest.fn((): unknown => chain),
  leftJoinLateral: jest.fn((): unknown => chain),
  where,
};
const cloudChain: Record<string, unknown> = {
  from: () => cloudChain,
  leftJoin: () => cloudChain,
  leftJoinLateral: () => cloudChain,
  where: () => cloudChain,
  orderBy: () => cloudChain,
  limit: () => cloudChain,
  then: (resolve: (value: unknown[]) => void) => {
    resolve([]);
  },
};
const selectByProjection = (fields: unknown): unknown =>
  fields !== null && typeof fields === 'object' && 'run_open' in fields ? cloudChain : chain;
const selectMock = jest.fn((_selection: unknown): unknown => chain);
const dbMock = { select: selectMock };

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return dbMock;
  },
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: 'https://session-ingest.test',
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: () => 'test-token',
}));

const mockSessionIngestPaths: string[] = [];

jest.mock('@/lib/session-ingest-web-request', () => ({
  assertSessionIngestWebDestination: () => {},
  sessionIngestWebRequest: async (path: string) => {
    mockSessionIngestPaths.push(path);
    return {
      url: `https://session-ingest.test${path}`,
      init: {
        headers: {
          Authorization: 'Bearer test-token',
          'x-kilo-service-authorization': 'Bearer fixture-sts-service',
        },
        redirect: 'error' as const,
      },
    };
  },
}));

jest.mock('@/lib/bounded-service-fetch', () => ({
  ...jest.requireActual('@/lib/bounded-service-fetch'),
  fetchWithinBudget: jest.fn(async () => ({
    ok: true,
    json: async () => ({
      sessions: liveSessions,
    }),
  })),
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

beforeEach(() => {
  mockSessionIngestPaths.length = 0;
  selectMock.mockClear();
  selectMock.mockImplementation(() => chain);
  chain.from.mockClear();
  chain.leftJoin.mockClear();
  chain.leftJoinLateral.mockClear();
  where.mockClear();
  for (const session of liveSessions) {
    session.status = 'busy';
  }
});

describe('listActiveSessions heartbeat enrichment', () => {
  it('drops former-organization rows while keeping personal, accessible, and unattributed rows', async () => {
    const result = await listActiveSessions({
      userId: 'user-1',
      organizationId: undefined,
      includeCloudAgentSessions: false,
    });

    expect(result.sessions.map(session => session.id).sort()).toEqual([
      'active-org',
      'personal',
      'unattributed',
    ]);
    const byId = new Map(result.sessions.map(session => [session.id, session]));
    expect(byId.get('personal')?.organizationId).toBeNull();
    expect(byId.get('active-org')?.organizationId).toBe('org-active');
    expect(byId.get('unattributed')?.organizationId).toBeNull();
    expect(byId.has('former-org')).toBe(false);
  });

  it.each([
    ['question', 'idle'],
    ['question', 'busy'],
    ['permission', 'idle'],
    ['permission', 'busy'],
  ])(
    'omits an earlier timestamp for live %s ahead of stored %s',
    async (liveStatus, storedStatus) => {
      liveSessions.forEach(session => {
        session.status = liveStatus;
      });
      where.mockResolvedValueOnce(
        enrichmentRows.map(row => ({
          ...row,
          status: storedStatus,
          status_updated_at: '2026-09-22 09:15:00+00',
        }))
      );

      const result = await listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: false,
      });

      expect(result.sessions.find(session => session.id === 'personal')).toMatchObject({
        status: liveStatus,
      });
      expect(result.sessions.find(session => session.id === 'personal')).not.toHaveProperty(
        'statusUpdatedAt'
      );
    }
  );

  it.each(['', '   '])(
    'falls back to the heartbeat title when the stored title is blank (%j)',
    async blankTitle => {
      where.mockResolvedValueOnce(enrichmentRows.map(row => ({ ...row, title: blankTitle })));

      const result = await listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: false,
      });

      expect(result.sessions.find(session => session.id === 'personal')?.title).toBe(
        'Live personal'
      );
    }
  );

  it('forwards sessionId and narrows the worker roster before enrichment', async () => {
    const result = await listActiveSessions({
      userId: 'user-1',
      organizationId: undefined,
      includeCloudAgentSessions: false,
      sessionId: 'personal',
    });

    expect(mockSessionIngestPaths).toEqual(['/api/sessions/active?sessionId=personal']);
    expect(result.sessions.map(session => session.id)).toEqual(['personal']);
  });

  it('skips Postgres enrichment when the targeted session is inactive', async () => {
    const result = await listActiveSessions({
      userId: 'user-1',
      organizationId: undefined,
      includeCloudAgentSessions: false,
      sessionId: 'missing',
    });

    expect(result.sessions).toEqual([]);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('prefers a non-blank stored title over the heartbeat title', async () => {
    where.mockResolvedValueOnce(enrichmentRows.map(row => ({ ...row, title: 'Renamed Session' })));

    const result = await listActiveSessions({
      userId: 'user-1',
      organizationId: undefined,
      includeCloudAgentSessions: false,
    });

    expect(result.sessions.find(session => session.id === 'personal')?.title).toBe(
      'Renamed Session'
    );
  });

  it.each(['question', 'permission', 'busy'])(
    'keeps the dated stored %s status when it remains the resolved status',
    async storedStatus => {
      where.mockResolvedValueOnce(
        enrichmentRows.map(row => ({
          ...row,
          status: storedStatus,
          status_updated_at: '2026-09-22 09:15:00+00',
        }))
      );

      const result = await listActiveSessions({
        userId: 'user-1',
        organizationId: undefined,
        includeCloudAgentSessions: false,
      });

      expect(result.sessions.find(session => session.id === 'personal')).toMatchObject({
        status: storedStatus,
        statusUpdatedAt: '2026-09-22T09:15:00.000Z',
      });
    }
  );

  it('projects cloud_agent_session_id and maps only non-null values', async () => {
    where.mockResolvedValueOnce(
      enrichmentRows.map(row => ({
        ...row,
        cloud_agent_session_id: row.session_id === 'personal' ? 'workspace-1' : null,
      }))
    );

    const result = await listActiveSessions({
      userId: 'user-1',
      organizationId: undefined,
      includeCloudAgentSessions: false,
    });

    const selectedFields = (selectMock.mock.calls[0]?.[0] ?? {}) as Record<
      string,
      { name?: string }
    >;
    expect(
      Object.values(selectedFields).some(column => column.name === 'cloud_agent_session_id')
    ).toBe(true);
    expect(result.sessions.find(session => session.id === 'personal')?.cloudAgentSessionId).toBe(
      'workspace-1'
    );
    expect(result.sessions.find(session => session.id === 'active-org')).not.toHaveProperty(
      'cloudAgentSessionId'
    );
  });

  it.each([false, true])(
    'fails closed when unfiltered enrichment rejects (includeCloudAgentSessions: %s)',
    async includeCloudAgentSessions => {
      where.mockRejectedValueOnce(new Error('synthetic enrichment failure'));
      selectMock.mockImplementation(selectByProjection);

      await expect(
        listActiveSessions({
          userId: 'user-1',
          organizationId: undefined,
          includeCloudAgentSessions,
        })
      ).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to resolve the organization context for active sessions',
      });
    }
  );

  it.each([false, true])(
    'fails closed when unfiltered enrichment times out (includeCloudAgentSessions: %s)',
    async includeCloudAgentSessions => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        where.mockImplementationOnce(() => new Promise<never>(() => {}));
        selectMock.mockImplementation(selectByProjection);

        const pending = listActiveSessions({
          userId: 'user-1',
          organizationId: undefined,
          includeCloudAgentSessions,
        });
        const rejection = pending.catch((error: unknown) => error);

        await jest.advanceTimersByTimeAsync(7_000);
        const error = await rejection;
        expect(error).toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Active sessions took too long to resolve',
        });
      } finally {
        warn.mockRestore();
        jest.useRealTimers();
      }
    }
  );
});
