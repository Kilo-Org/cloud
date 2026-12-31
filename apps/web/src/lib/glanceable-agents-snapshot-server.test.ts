import type { ActiveSession } from '@/lib/active-sessions-list';
import { normalizePullRequestState } from '@kilocode/app-shared/cloud-agent';
import { listActiveSessions } from '@/lib/active-sessions-list';
import {
  readCloudAgentWidgetApprovalKey,
  readCloudAgentWidgetApprovalKeys,
} from '@/lib/cloud-agent-next/cloud-agent-internal-api';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { SESSION_LIVE_ACTIVITY_MAX_AGE_MS } from '@kilocode/notifications/schemas';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

jest.mock('@/lib/active-sessions-list', () => ({
  listActiveSessions: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/cloud-agent-internal-api', () => ({
  readCloudAgentWidgetApprovalKey: jest.fn(),
  readCloudAgentWidgetApprovalKeys: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn(), selectDistinct: jest.fn() },
}));

import {
  buildGlanceableDeliveryForUser,
  buildHomeWidgetResponseForUser,
  isSessionCardPrOpened,
} from './glanceable-agents-snapshot-server';

const mockedListActiveSessions = listActiveSessions as jest.MockedFunction<
  typeof listActiveSessions
>;
const mockedReadApprovalKey = jest.mocked(readCloudAgentWidgetApprovalKey);
const mockedReadApprovalKeys = jest.mocked(readCloudAgentWidgetApprovalKeys);
const limit = jest.fn(
  async (_count: number): Promise<{ cloudAgentSessionId: string | null }[]> => []
);
const where = jest.fn(() => ({ limit }));

const KEY = 'a'.repeat(64);
const CLOUD_SESSION = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

describe('buildHomeWidgetResponseForUser', () => {
  beforeEach(() => {
    mockedListActiveSessions.mockReset();
    mockedReadApprovalKey.mockReset();
    mockedReadApprovalKeys.mockReset();
    limit.mockReset();
    limit.mockResolvedValue([]);
    jest.mocked(db.select).mockReset();
    jest.mocked(db.selectDistinct).mockReset();
    jest.mocked(db.select).mockReturnValue({ from: () => ({ where }) } as never);
  });

  it('copies no forbidden session field into the snapshot', async () => {
    const sessions: (ActiveSession & { organizationName?: string })[] = [
      {
        id: 'ses_raw_1',
        status: 'busy',
        title: 'Secret prompt',
        connectionId: 'conn-1',
        gitUrl: 'github.com/acme/repo',
        organizationName: 'Acme Org',
        organizationId: 'org-9',
      },
      {
        id: 'ses_raw_2',
        status: 'question',
        title: 'Another secret',
        connectionId: 'conn-2',
        statusUpdatedAt: '2026-08-27T10:00:00.000Z',
      },
    ];
    mockedListActiveSessions.mockResolvedValue({ sessions });

    const { snapshot } = await buildHomeWidgetResponseForUser({
      userId: 'oauth/user-1',
      organizationId: 'org-9',
    });

    const json = JSON.stringify(snapshot);
    expect(json).not.toContain('Secret prompt');
    expect(json).not.toContain('Another secret');
    expect(json).not.toContain('github.com/acme/repo');
    expect(json).not.toContain('ses_raw_1');
    expect(json).not.toContain('ses_raw_2');
    expect(json).not.toContain('Acme Org');
    expect(json).not.toContain('oauth/user-1');
    expect(json).not.toContain('org-9');

    expect(snapshot.status).toBe('happy');
    expect(snapshot.running).toBe(1);
    expect(snapshot.needsInput).toBe(1);
    // A timestamp is the one session-derived value the snapshot may carry.
    expect(snapshot.needsInputSince).toBe('2026-08-27T10:00:00.000Z');
  });

  it('publishes the shared offline redraw timeline with scheduled wakes and device-local midnight', async () => {
    const now = Date.now();
    const firstWake = new Date(now + 10 * 60 * 1000).toISOString();
    const secondWake = new Date(now + 20 * 60 * 1000).toISOString();
    mockedListActiveSessions.mockResolvedValue({
      sessions: [
        {
          id: 'ses_wake_1',
          status: 'scheduled',
          title: 'Wake',
          connectionId: 'cloud-agent',
          scheduledAt: firstWake,
        },
        {
          id: 'ses_wake_2',
          status: 'scheduled',
          title: 'Later',
          connectionId: 'cloud-agent',
          scheduledAt: secondWake,
        },
      ],
    });
    const response = await buildHomeWidgetResponseForUser(
      { userId: 'oauth/user-1', organizationId: null },
      undefined,
      'UTC'
    );
    const times = response.redrawTimeline?.map(entry => entry.at) ?? [];
    const date = new Date(now);
    const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
    expect(times).toContain(Date.parse(firstWake));
    expect(times).toContain(Date.parse(secondWake));
    expect(times).toContain(midnight);
    expect(times).toContain(Date.parse(response.snapshot.expiresAt));
    expect(new Set(times).size).toBe(times.length);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('omits the device-local redraw timeline when the caller timezone is missing or invalid', async () => {
    mockedListActiveSessions.mockResolvedValue({ sessions: [] });
    const scope = { userId: 'oauth/user-1', organizationId: null };
    expect((await buildHomeWidgetResponseForUser(scope)).redrawTimeline).toBeUndefined();
    expect(
      (await buildHomeWidgetResponseForUser(scope, undefined, 'Mars/Olympus')).redrawTimeline
    ).toBeUndefined();
    expect(
      (await buildHomeWidgetResponseForUser(scope, undefined, 'America/Los_Angeles')).redrawTimeline
    ).toBeDefined();
  });

  it('reports no wait when nothing needs input', async () => {
    mockedListActiveSessions.mockResolvedValue({
      sessions: [
        {
          id: 'ses_raw_3',
          status: 'busy',
          title: 'Running',
          connectionId: 'conn-3',
          statusUpdatedAt: '2026-08-27T10:00:00.000Z',
        },
      ],
    });

    const { snapshot } = await buildHomeWidgetResponseForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    expect(snapshot.running).toBe(1);
    expect(snapshot.needsInputSince).toBeNull();
  });

  it('builds private Home details and generic counts from one complete authorized list', async () => {
    mockedListActiveSessions.mockResolvedValue({
      sessions: [
        {
          id: 'raw-session',
          status: 'permission',
          title: 'Home only',
          connectionId: 'raw-connection',
        },
      ],
    });
    const response = await buildHomeWidgetResponseForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });
    expect(mockedListActiveSessions).toHaveBeenCalledTimes(1);
    expect(mockedListActiveSessions).toHaveBeenCalledWith({
      userId: 'oauth/user-1',
      organizationId: null,
      includeCloudAgentSessions: true,
      requireCompleteSnapshot: true,
    });
    expect(response.snapshot.needsInput).toBe(1);
    expect(response.home.primaryKind).toBe('needsInput');
    expect(response.home.primaryTitle).toBe('Home only');
    expect(response.refreshAt).toBe(Date.parse(response.snapshot.updatedAt) + 30 * 60 * 1000);
    expect(JSON.stringify(response.snapshot)).not.toContain('Home only');
    expect(JSON.stringify(response)).not.toContain('raw-session');
    expect(JSON.stringify(response)).not.toContain('raw-connection');
  });

  it('does not synthesize a successful Home response from an upstream failure', async () => {
    mockedListActiveSessions.mockRejectedValue(new Error('source unavailable'));
    await expect(
      buildHomeWidgetResponseForUser({ userId: 'oauth/user-1', organizationId: null })
    ).rejects.toThrow('source unavailable');
  });

  describe('approval identity', () => {
    const permissionRows: ActiveSession[] = [
      {
        id: 'ses_newer_permission',
        status: 'permission',
        title: 'Newer approval',
        connectionId: 'cloud-agent',
        statusUpdatedAt: '2026-10-09T09:00:00.000Z',
      },
      { id: 'ses_running', status: 'busy', title: 'Running', connectionId: 'cloud-agent' },
      {
        id: 'ses_oldest_permission',
        status: 'permission',
        title: 'Oldest approval',
        connectionId: 'cloud-agent',
        statusUpdatedAt: '2026-10-09T08:00:00.000Z',
        cloudAgentSessionId: CLOUD_SESSION,
      },
    ];

    it('binds only the oldest approvable cloud permission and ranks it first', async () => {
      mockedListActiveSessions.mockResolvedValue({ sessions: permissionRows });
      mockedReadApprovalKey.mockResolvedValue({ approvalKey: KEY, command: 'npm test' });

      const response = await buildHomeWidgetResponseForUser({
        userId: 'oauth/user-1',
        organizationId: 'org-9',
      });

      expect(mockedReadApprovalKey).toHaveBeenCalledTimes(1);
      expect(mockedReadApprovalKey).toHaveBeenCalledWith(
        {
          userId: 'oauth/user-1',
          organizationId: 'org-9',
          kiloSessionId: 'ses_oldest_permission',
          cloudAgentSessionId: CLOUD_SESSION,
        },
        undefined
      );
      expect(response.details.approvalKey).toBe(KEY);
      expect(response.home).toMatchObject({
        approvalKey: KEY,
        canApprove: true,
        primaryTitle: 'Oldest approval',
      });
      expect(db.select).not.toHaveBeenCalled();
      expect(JSON.stringify(response.snapshot)).not.toContain(KEY);
      const json = JSON.stringify(response);
      for (const raw of ['ses_oldest_permission', 'ses_newer_permission', CLOUD_SESSION]) {
        expect(json).not.toContain(raw);
      }
    });

    it('keeps valid counts and omits approval when the identity read fails', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockedListActiveSessions.mockResolvedValue({ sessions: permissionRows });
      mockedReadApprovalKey.mockRejectedValue(new Error(`upstream ${CLOUD_SESSION} perm_secret`));

      const response = await buildHomeWidgetResponseForUser({
        userId: 'oauth/user-1',
        organizationId: null,
      });

      expect(response.snapshot.needsInput).toBe(2);
      expect(response.snapshot.running).toBe(1);
      expect(response.details.approvalKey).toBeNull();
      expect(response.home).toMatchObject({ approvalKey: null, canApprove: false });
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(CLOUD_SESSION);
      expect(logged).not.toContain('perm_secret');
      expect(logged).not.toContain('ses_oldest_permission');
      expect(logged).not.toContain('oauth/user-1');
      warn.mockRestore();
    });

    it('reuses the listed runtime id without querying cli_sessions_v2 for the front approval', async () => {
      const front = { ...permissionRows[2]!, cloudAgentSessionId: CLOUD_SESSION };
      mockedListActiveSessions.mockResolvedValue({
        sessions: [permissionRows[0]!, permissionRows[1]!, front],
      });
      mockedReadApprovalKey.mockResolvedValue({ approvalKey: KEY, command: 'npm test' });

      const response = await buildHomeWidgetResponseForUser({
        userId: 'oauth/user-1',
        organizationId: 'org-9',
      });

      expect(db.select).not.toHaveBeenCalled();
      expect(mockedReadApprovalKey).toHaveBeenCalledWith(
        {
          userId: 'oauth/user-1',
          organizationId: 'org-9',
          kiloSessionId: 'ses_oldest_permission',
          cloudAgentSessionId: CLOUD_SESSION,
        },
        undefined
      );
      expect(response.details.approvalKey).toBe(KEY);
    });

    it('asks for no identity when the approvable row is a remote CLI session', async () => {
      mockedListActiveSessions.mockResolvedValue({
        sessions: permissionRows.map(row => ({
          ...row,
          cloudAgentSessionId: row.status === 'permission' ? undefined : row.cloudAgentSessionId,
        })),
      });

      const response = await buildHomeWidgetResponseForUser({
        userId: 'oauth/user-1',
        organizationId: null,
      });

      expect(db.select).not.toHaveBeenCalled();
      expect(mockedReadApprovalKey).not.toHaveBeenCalled();
      expect(response.details.approvalKey).toBeNull();
    });

    it('reads nothing when no permission row waits', async () => {
      mockedListActiveSessions.mockResolvedValue({
        sessions: [
          { id: 'ses_question', status: 'question', title: 'Answer', connectionId: 'cloud-agent' },
        ],
      });

      const response = await buildHomeWidgetResponseForUser({
        userId: 'oauth/user-1',
        organizationId: null,
      });

      expect(db.select).not.toHaveBeenCalled();
      expect(mockedReadApprovalKey).not.toHaveBeenCalled();
      expect(response.home.canApprove).toBe(false);
    });

    it('binds the cloud-agent permission over an older non-cloud permission', async () => {
      mockedListActiveSessions.mockResolvedValue({
        sessions: [
          {
            id: 'ses_old_cli',
            status: 'permission',
            title: 'Old CLI approval',
            connectionId: 'cli-1',
            statusUpdatedAt: '2026-10-09T07:00:00.000Z',
          },
          {
            id: 'ses_new_cloud',
            status: 'permission',
            title: 'New cloud approval',
            connectionId: 'cloud-agent',
            statusUpdatedAt: '2026-10-09 08:00:00+00',
            cloudAgentSessionId: CLOUD_SESSION,
          },
        ],
      });
      mockedReadApprovalKey.mockResolvedValue({ approvalKey: KEY, command: 'npm test' });

      const response = await buildHomeWidgetResponseForUser({
        userId: 'oauth/user-1',
        organizationId: 'org-9',
      });

      expect(mockedReadApprovalKey).toHaveBeenCalledWith(
        {
          userId: 'oauth/user-1',
          organizationId: 'org-9',
          kiloSessionId: 'ses_new_cloud',
          cloudAgentSessionId: CLOUD_SESSION,
        },
        undefined
      );
      expect(response.home).toMatchObject({
        approvalKey: KEY,
        canApprove: true,
        primaryTitle: 'New cloud approval',
      });
    });

    it('ranks a non-existent calendar date last', async () => {
      mockedListActiveSessions.mockResolvedValue({
        sessions: [
          {
            id: 'ses_rollover',
            status: 'permission',
            title: 'Invalid date',
            connectionId: 'cloud-agent',
            statusUpdatedAt: '2026-02-30',
          },
          {
            id: 'ses_dated',
            status: 'permission',
            title: 'Dated',
            connectionId: 'cloud-agent',
            statusUpdatedAt: '2026-03-05T00:00:00.000Z',
            cloudAgentSessionId: CLOUD_SESSION,
          },
        ],
      });
      mockedReadApprovalKey.mockResolvedValue({ approvalKey: KEY, command: 'npm test' });

      const response = await buildHomeWidgetResponseForUser({
        userId: 'oauth/user-1',
        organizationId: 'org-9',
      });

      expect(mockedReadApprovalKey).toHaveBeenCalledWith(
        {
          userId: 'oauth/user-1',
          organizationId: 'org-9',
          kiloSessionId: 'ses_dated',
          cloudAgentSessionId: CLOUD_SESSION,
        },
        undefined
      );
      expect(response.home).toMatchObject({ primaryTitle: 'Dated' });
    });
  });
});

describe('buildGlanceableDeliveryForUser', () => {
  type Fields = Record<string, unknown>;
  let followedRows: { sessionId: string | null }[];
  let storedRows: Fields[];
  let cloudRows: { cloudAgentSessionId: string | null }[];
  let followedWhere: SQL | undefined;
  let storedFields: Fields | undefined;
  let joinPredicates: SQL[];
  let tokenSelectCalls: number;
  let identitySelectCalls: number;
  let storedSelectCalls: number;
  let followedGate: Promise<void> | undefined;
  let onStoredResolved: (() => void) | undefined;

  const joinedFollowedRows = (): Fields[] => {
    const joined: Fields[] = [];
    for (const token of followedRows) {
      if (token.sessionId === null) continue;
      const stored = storedRows.find(row => row.sessionId === token.sessionId);
      joined.push({
        followedSessionId: token.sessionId,
        sessionId: stored?.sessionId ?? null,
        title: stored?.title ?? null,
        statusUpdatedAt: stored?.statusUpdatedAt ?? null,
        // A joined cli_sessions_v2 row always carries these non-null timestamps.
        updatedAt: stored?.updatedAt ?? '2026-10-12 09:00:00+00',
        summary: stored?.summary ?? null,
        lastActivityAt: stored?.lastActivityAt ?? null,
        costMicrodollars: stored?.costMicrodollars ?? null,
        createdAt: stored?.createdAt ?? '2026-10-12 08:00:00+00',
        prVerifiedAt: stored?.prVerifiedAt ?? null,
        prState: stored?.prState ?? null,
        prFromWorkspace: stored?.prFromWorkspace ?? null,
        cloudAgentSessionId: stored?.cloudAgentSessionId ?? null,
      });
    }
    return joined;
  };

  beforeEach(() => {
    mockedListActiveSessions.mockReset();
    mockedReadApprovalKey.mockReset();
    mockedReadApprovalKeys.mockReset();
    followedRows = [];
    storedRows = [];
    cloudRows = [];
    followedWhere = undefined;
    storedFields = undefined;
    joinPredicates = [];
    tokenSelectCalls = 0;
    identitySelectCalls = 0;
    storedSelectCalls = 0;
    followedGate = undefined;
    onStoredResolved = undefined;
    // Route each query by its selected fields: the approval identity read and
    // the single followed-sessions read (a distinct token subquery left joined
    // to the scoped session, worktree and pull request rows).
    jest.mocked(db.select).mockReset();
    jest.mocked(db.select).mockImplementation(((fields: Fields) => {
      if ('prState' in fields) {
        storedSelectCalls += 1;
        storedFields = fields;
        const rows = joinedFollowedRows();
        return {
          from: () => ({
            leftJoin: (_target: unknown, predicate: SQL) => {
              joinPredicates.push(predicate);
              return {
                leftJoin: (_next: unknown, nextPredicate: SQL) => {
                  joinPredicates.push(nextPredicate);
                  return {
                    leftJoinLateral: async () => {
                      if (followedGate !== undefined) await followedGate;
                      onStoredResolved?.();
                      return rows;
                    },
                  };
                },
              };
            },
          }),
        };
      }
      identitySelectCalls += 1;
      return { from: () => ({ where: () => ({ limit: async () => cloudRows }) }) };
    }) as never);
    jest.mocked(db.selectDistinct).mockReset();
    jest.mocked(db.selectDistinct).mockImplementation((() => {
      const sessionId = sql`followed_sessions.session_id`;
      return {
        from: () => ({
          where: (predicate: SQL) => {
            tokenSelectCalls += 1;
            followedWhere = predicate;
            return { sessionId, as: () => ({ sessionId }) };
          },
        }),
      };
    }) as never);
  });

  const running: ActiveSession = {
    id: 'ses_running',
    status: 'busy',
    title: 'Running work',
    connectionId: 'cloud-agent',
    statusUpdatedAt: '2026-10-12T09:00:00.000Z',
  };
  const waiting: ActiveSession = {
    id: 'ses_waiting',
    status: 'permission',
    title: 'Followed approval',
    connectionId: 'cloud-agent',
    statusUpdatedAt: '2026-10-12T09:30:00.000Z',
    cloudAgentSessionId: CLOUD_SESSION,
  };

  it('counts only the sessions no session card follows on the aggregate card', async () => {
    mockedListActiveSessions.mockResolvedValue({ sessions: [running, waiting] });
    followedRows = [{ sessionId: 'ses_waiting' }];
    cloudRows = [{ cloudAgentSessionId: CLOUD_SESSION }];
    mockedReadApprovalKey.mockResolvedValue({ approvalKey: KEY, command: 'npm test' });

    const delivery = await buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    // Home keeps every session; the aggregate card leaves the followed one out.
    expect(delivery.response.snapshot).toMatchObject({ running: 1, needsInput: 1 });
    expect(delivery.liveActivitySnapshot).toMatchObject({
      status: 'happy',
      running: 1,
      needsInput: 0,
      needsApproval: 0,
    });
    expect(JSON.stringify(delivery.liveActivitySnapshot)).not.toContain('ses_waiting');
    expect(delivery.sessionCards).toEqual([
      {
        sessionId: 'ses_waiting',
        row: {
          title: 'Followed approval',
          status: 'permission',
          statusUpdatedAt: '2026-10-12T09:30:00.000Z',
          scheduledAt: null,
          approvalKey: KEY,
          summary: null,
          permissionCommand: 'npm test',
          lastActivityAt: null,
          costMicrodollars: null,
          startedAt: null,
          prOpened: false,
        },
      },
    ]);
  });

  it('leaves the aggregate card empty when every session is followed', async () => {
    mockedListActiveSessions.mockResolvedValue({ sessions: [running] });
    followedRows = [{ sessionId: 'ses_running' }];

    const delivery = await buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    expect(delivery.response.snapshot.running).toBe(1);
    expect(delivery.liveActivitySnapshot).toMatchObject({ status: 'empty', running: 0 });
    expect(delivery.sessionCards[0]?.row).toMatchObject({ status: 'busy', approvalKey: null });
  });

  it('finishes a followed session that left the list and ends a missing one', async () => {
    mockedListActiveSessions.mockResolvedValue({ sessions: [running] });
    followedRows = [{ sessionId: 'ses_finished' }, { sessionId: 'ses_deleted' }];
    storedRows = [
      {
        sessionId: 'ses_finished',
        title: 'Done work',
        // Production-shaped PostgreSQL timestamp text.
        statusUpdatedAt: '2026-10-12 09:45:12.945+00',
        updatedAt: '2026-10-12 09:46:00+00',
        summary: {
          step: null,
          plan: { done: 1, total: 2, current: 'tests' },
          changes: { files: 2, added: 10, removed: 3 },
          failure: { kind: 'provider' },
        },
        lastActivityAt: '2026-10-12 09:46:00+00',
        costMicrodollars: 12345,
        createdAt: '2026-10-12 09:00:00+00',
        prVerifiedAt: '2026-10-12 09:40:00+00',
        prState: 'open',
      },
    ];

    const delivery = await buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    expect(delivery.liveActivitySnapshot.running).toBe(1);
    expect(delivery.sessionCards).toEqual([
      {
        sessionId: 'ses_finished',
        row: {
          title: 'Done work',
          status: 'idle',
          statusUpdatedAt: '2026-10-12T09:45:12.945Z',
          scheduledAt: null,
          approvalKey: null,
          summary: {
            step: null,
            plan: { done: 1, total: 2, current: 'tests' },
            changes: { files: 2, added: 10, removed: 3 },
            failure: { kind: 'provider' },
          },
          permissionCommand: null,
          lastActivityAt: '2026-10-12T09:46:00.000Z',
          costMicrodollars: 12345,
          startedAt: '2026-10-12T09:00:00.000Z',
          prOpened: true,
        },
      },
      { sessionId: 'ses_deleted', row: null },
    ]);
  });

  it('reports only a verified pull request that is still open or not yet synced', () => {
    expect(isSessionCardPrOpened({ verified: true, state: 'open' })).toBe(true);
    expect(isSessionCardPrOpened({ verified: true, state: 'draft' })).toBe(true);
    // Verified, but the webhook has not synced the state yet: just opened.
    expect(isSessionCardPrOpened({ verified: true, state: null })).toBe(true);
    expect(isSessionCardPrOpened({ verified: true, state: 'unknown' })).toBe(true);
    // A merged or closed pull request is not news on the card.
    expect(isSessionCardPrOpened({ verified: true, state: 'merged' })).toBe(false);
    expect(isSessionCardPrOpened({ verified: true, state: 'closed' })).toBe(false);
    // A legacy unrecognized state normalized on the wire is closed, not pending.
    expect(
      isSessionCardPrOpened({ verified: true, state: normalizePullRequestState('reopened') })
    ).toBe(false);
    // A stored link GitHub never verified is no evidence.
    expect(isSessionCardPrOpened({ verified: false, state: 'open' })).toBe(false);
  });

  it('does not report a merged pull request or an unverified link on a finished card', async () => {
    mockedListActiveSessions.mockResolvedValue({ sessions: [] });
    followedRows = [{ sessionId: 'ses_merged' }, { sessionId: 'ses_unverified' }];
    const base = {
      title: 'Done work',
      statusUpdatedAt: '2026-10-12 09:45:00+00',
      updatedAt: '2026-10-12 09:46:00+00',
      summary: null,
      lastActivityAt: null,
      costMicrodollars: null,
      createdAt: '2026-10-12 09:00:00+00',
    };
    storedRows = [
      {
        ...base,
        sessionId: 'ses_merged',
        prVerifiedAt: '2026-10-12 09:40:00+00',
        prState: 'merged',
      },
      { ...base, sessionId: 'ses_unverified', prVerifiedAt: null, prState: null },
    ];

    const delivery = await buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    expect(delivery.sessionCards.map(card => card.row?.prOpened)).toEqual([false, false]);
  });

  it('reads the state of a listed session pull request', async () => {
    mockedListActiveSessions.mockResolvedValue({
      sessions: [
        {
          ...running,
          associatedPr: {
            url: 'https://github.com/acme/repo/pull/7',
            number: 7,
            state: 'closed',
            title: null,
            headSha: null,
            lastSyncedAt: '2026-10-12T09:00:00.000Z',
            reviewDecision: null,
            reviewDecisionPending: false,
            observations: null,
            platform: 'github',
            baseRef: null,
            stackNumber: null,
            stackPosition: null,
            stackSize: null,
          },
        },
      ],
    });
    followedRows = [{ sessionId: 'ses_running' }];

    const delivery = await buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    expect(delivery.sessionCards[0]?.row?.prOpened).toBe(false);
  });

  it('reads followed tokens and stored rows in one scope-filtered query', async () => {
    mockedListActiveSessions.mockResolvedValue({ sessions: [running] });
    followedRows = [
      { sessionId: 'ses_running' },
      // The same session followed on another device must not duplicate rows.
      { sessionId: 'ses_running' },
      { sessionId: 'ses_missing' },
    ];
    storedRows = [
      {
        sessionId: 'ses_running',
        title: 'Running work',
        statusUpdatedAt: '2026-10-12 09:00:00+00',
        updatedAt: '2026-10-12 09:00:00+00',
        summary: null,
        lastActivityAt: null,
        costMicrodollars: null,
        createdAt: '2026-10-12 08:00:00+00',
        prVerifiedAt: null,
        prState: null,
        prFromWorkspace: null,
      },
    ];

    const delivery = await buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    expect(tokenSelectCalls).toBe(1);
    expect(storedSelectCalls).toBe(1);
    expect(identitySelectCalls).toBe(0);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.selectDistinct).toHaveBeenCalledTimes(1);
    expect(Object.keys(storedFields ?? {})).toEqual(
      expect.arrayContaining([
        'followedSessionId',
        'sessionId',
        'title',
        'statusUpdatedAt',
        'updatedAt',
        'summary',
        'lastActivityAt',
        'costMicrodollars',
        'createdAt',
        'prVerifiedAt',
        'prState',
        'cloudAgentSessionId',
      ])
    );
    const joinedPredicates = joinPredicates.map(predicate => new PgDialect().sqlToQuery(predicate));
    expect(joinedPredicates.some(predicate => predicate.params.includes('oauth/user-1'))).toBe(
      true
    );
    expect(
      joinedPredicates.some(predicate => predicate.sql.includes('"cli_sessions_v2"."kilo_user_id"'))
    ).toBe(true);
    expect(delivery.sessionCards.map(card => card.sessionId)).toEqual([
      'ses_running',
      'ses_missing',
    ]);
    expect(delivery.sessionCards[1]).toEqual({ sessionId: 'ses_missing', row: null });
  });

  it('ignores session card tokens older than the ActivityKit lifetime', async () => {
    mockedListActiveSessions.mockResolvedValue({ sessions: [running] });

    await buildGlanceableDeliveryForUser({ userId: 'oauth/user-1', organizationId: null });

    if (followedWhere === undefined) throw new Error('expected the followed token read');
    const query = new PgDialect().sqlToQuery(followedWhere);
    expect(query.sql).toContain(
      '"user_activity_tokens"."created_at" > now() - make_interval(secs =>'
    );
    expect(query.params).toContain(SESSION_LIVE_ACTIVITY_MAX_AGE_MS / 1000);
  });

  it('reuses the Home snapshot when no session is followed', async () => {
    mockedListActiveSessions.mockResolvedValue({ sessions: [running] });

    const delivery = await buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    expect(delivery.liveActivitySnapshot).toBe(delivery.response.snapshot);
    expect(delivery.sessionCards).toEqual([]);
  });

  it('uses one scoped batch for multiple followed permission identities', async () => {
    const otherKiloSession = 'ses_00000000000000000000000002';
    const thirdKiloSession = 'ses_00000000000000000000000003';
    const other: ActiveSession = {
      id: otherKiloSession,
      status: 'permission',
      title: 'Second followed approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:40:00.000Z',
    };
    const SECOND_CLOUD_SESSION = 'workspace_00000000-0000-4000-8000-000000000002';
    const third: ActiveSession = {
      id: thirdKiloSession,
      status: 'permission',
      title: 'Third followed approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:50:00.000Z',
    };
    const THIRD_CLOUD_SESSION = 'workspace_00000000-0000-4000-8000-000000000003';
    const SECOND_KEY = 'b'.repeat(64);
    const THIRD_KEY = 'c'.repeat(64);
    mockedListActiveSessions.mockResolvedValue({ sessions: [waiting, other, third] });
    followedRows = [
      { sessionId: 'ses_waiting' },
      { sessionId: otherKiloSession },
      { sessionId: thirdKiloSession },
    ];
    storedRows = [
      { sessionId: 'ses_waiting', cloudAgentSessionId: CLOUD_SESSION },
      { sessionId: otherKiloSession, cloudAgentSessionId: SECOND_CLOUD_SESSION },
      { sessionId: thirdKiloSession, cloudAgentSessionId: THIRD_CLOUD_SESSION },
    ];
    cloudRows = [{ cloudAgentSessionId: CLOUD_SESSION }];
    mockedReadApprovalKey.mockResolvedValue({ approvalKey: KEY, command: 'front command' });
    mockedReadApprovalKeys.mockResolvedValue([
      { approvalKey: SECOND_KEY, command: 'second command' },
      { approvalKey: THIRD_KEY, command: 'third command' },
    ]);

    const delivery = await buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    expect(tokenSelectCalls).toBe(1);
    // The front card reuses the listed runtime id without a scoped lookup.
    expect(identitySelectCalls).toBe(0);
    expect(storedSelectCalls).toBe(1);
    expect(mockedReadApprovalKey).toHaveBeenCalledTimes(1);
    expect(mockedReadApprovalKey).toHaveBeenCalledWith(
      {
        userId: 'oauth/user-1',
        organizationId: null,
        kiloSessionId: 'ses_waiting',
        cloudAgentSessionId: CLOUD_SESSION,
      },
      undefined
    );
    expect(mockedReadApprovalKeys).toHaveBeenCalledTimes(1);
    expect(mockedReadApprovalKeys).toHaveBeenCalledWith(
      {
        userId: 'oauth/user-1',
        organizationId: null,
        sessions: [
          { kiloSessionId: otherKiloSession, cloudAgentSessionId: SECOND_CLOUD_SESSION },
          { kiloSessionId: thirdKiloSession, cloudAgentSessionId: THIRD_CLOUD_SESSION },
        ],
      },
      undefined
    );
    expect(
      delivery.sessionCards.map(card => [card.row?.approvalKey, card.row?.permissionCommand])
    ).toEqual([
      [KEY, 'front command'],
      [SECOND_KEY, 'second command'],
      [THIRD_KEY, 'third command'],
    ]);
  });

  it('keeps card rows and counts when the followed approval batch fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const otherKiloSession = 'ses_00000000000000000000000002';
    const other: ActiveSession = {
      id: otherKiloSession,
      status: 'permission',
      title: 'Second followed approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:40:00.000Z',
    };
    const SECOND_CLOUD_SESSION = 'workspace_00000000-0000-4000-8000-000000000002';
    mockedListActiveSessions.mockResolvedValue({ sessions: [waiting, other] });
    followedRows = [{ sessionId: 'ses_waiting' }, { sessionId: otherKiloSession }];
    storedRows = [
      { sessionId: 'ses_waiting', cloudAgentSessionId: CLOUD_SESSION },
      { sessionId: otherKiloSession, cloudAgentSessionId: SECOND_CLOUD_SESSION },
    ];
    cloudRows = [{ cloudAgentSessionId: CLOUD_SESSION }];
    mockedReadApprovalKey.mockResolvedValue({ approvalKey: KEY, command: 'front command' });
    mockedReadApprovalKeys.mockRejectedValue(
      new Error(`batch failed ${SECOND_CLOUD_SESSION} per_widget_secret`)
    );

    try {
      const delivery = await buildGlanceableDeliveryForUser({
        userId: 'oauth/user-1',
        organizationId: null,
      });

      expect(delivery.response.snapshot).toMatchObject({ needsInput: 2 });
      expect(delivery.liveActivitySnapshot).toMatchObject({ status: 'empty' });
      expect(delivery.sessionCards).toMatchObject([
        {
          sessionId: 'ses_waiting',
          row: { title: 'Followed approval', approvalKey: KEY, permissionCommand: 'front command' },
        },
        {
          sessionId: otherKiloSession,
          row: { title: 'Second followed approval', approvalKey: null, permissionCommand: null },
        },
      ]);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(SECOND_CLOUD_SESSION);
      expect(logged).not.toContain('per_widget_secret');
      expect(logged).not.toContain(otherKiloSession);
    } finally {
      warn.mockRestore();
    }
  });

  it('excludes non-control and malformed targets from the shared batch', async () => {
    const validKiloSession = 'ses_00000000000000000000000004';
    const retiredKiloSession = 'ses_00000000000000000000000005';
    const malformedKiloSession = 'legacy_session';
    const validCloudSession = 'workspace_00000000-0000-4000-8000-000000000004';
    const RETIRED_CLOUD_SESSION = 'agent_00000000-0000-4000-8000-000000000005';
    const MALFORMED_CLOUD_SESSION = 'not-a-workspace-session';
    const VALID_KEY = 'd'.repeat(64);
    const valid: ActiveSession = {
      id: validKiloSession,
      status: 'permission',
      title: 'Valid followed approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:40:00.000Z',
    };
    const retired: ActiveSession = {
      id: retiredKiloSession,
      status: 'permission',
      title: 'Retired followed approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:45:00.000Z',
    };
    const malformedCloud: ActiveSession = {
      id: 'ses_00000000000000000000000006',
      status: 'permission',
      title: 'Malformed cloud approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:46:00.000Z',
    };
    const malformedKilo: ActiveSession = {
      id: malformedKiloSession,
      status: 'permission',
      title: 'Malformed Kilo approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:47:00.000Z',
    };
    mockedListActiveSessions.mockResolvedValue({
      sessions: [waiting, valid, retired, malformedCloud, malformedKilo],
    });
    followedRows = [
      { sessionId: 'ses_waiting' },
      { sessionId: validKiloSession },
      { sessionId: retiredKiloSession },
      { sessionId: malformedCloud.id },
      { sessionId: malformedKiloSession },
    ];
    storedRows = [
      { sessionId: 'ses_waiting', cloudAgentSessionId: CLOUD_SESSION },
      { sessionId: validKiloSession, cloudAgentSessionId: validCloudSession },
      { sessionId: retiredKiloSession, cloudAgentSessionId: RETIRED_CLOUD_SESSION },
      { sessionId: malformedCloud.id, cloudAgentSessionId: MALFORMED_CLOUD_SESSION },
      { sessionId: malformedKiloSession, cloudAgentSessionId: validCloudSession },
    ];
    cloudRows = [{ cloudAgentSessionId: CLOUD_SESSION }];
    mockedReadApprovalKey.mockResolvedValue({ approvalKey: KEY, command: 'front command' });
    mockedReadApprovalKeys.mockResolvedValue([
      { approvalKey: VALID_KEY, command: 'valid command' },
    ]);

    const delivery = await buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });

    expect(mockedReadApprovalKeys).toHaveBeenCalledTimes(1);
    expect(mockedReadApprovalKeys).toHaveBeenCalledWith(
      {
        userId: 'oauth/user-1',
        organizationId: null,
        sessions: [{ kiloSessionId: validKiloSession, cloudAgentSessionId: validCloudSession }],
      },
      undefined
    );
    expect(delivery.sessionCards.map(card => [card.sessionId, card.row?.approvalKey])).toEqual([
      ['ses_waiting', KEY],
      [validKiloSession, VALID_KEY],
      [retiredKiloSession, null],
      [malformedCloud.id, null],
      [malformedKiloSession, null],
    ]);
  });

  it('starts the front approval and the followed approval batch in one wave', async () => {
    const secondCloudSession = 'workspace_00000000-0000-4000-8000-000000000002';
    const secondKey = 'b'.repeat(64);
    const front: ActiveSession = {
      id: 'ses_front',
      status: 'permission',
      title: 'Front approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:00:00.000Z',
      cloudAgentSessionId: CLOUD_SESSION,
    };
    const followedApproval: ActiveSession = {
      id: 'ses_00000000000000000000000002',
      status: 'permission',
      title: 'Followed approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:30:00.000Z',
    };
    const frontReply = Promise.withResolvers<{
      approvalKey: string | null;
      command: string | null;
    }>();
    const batchReply =
      Promise.withResolvers<{ approvalKey: string | null; command: string | null }[]>();
    let frontStarted = false;
    let batchStarted = false;
    mockedReadApprovalKey.mockImplementation(() => {
      frontStarted = true;
      return frontReply.promise;
    });
    mockedReadApprovalKeys.mockImplementation(() => {
      batchStarted = true;
      return batchReply.promise;
    });
    mockedListActiveSessions.mockResolvedValue({ sessions: [front, followedApproval] });
    followedRows = [{ sessionId: front.id }, { sessionId: followedApproval.id }];
    storedRows = [
      { sessionId: front.id, cloudAgentSessionId: CLOUD_SESSION },
      { sessionId: followedApproval.id, cloudAgentSessionId: secondCloudSession },
    ];

    const deliveryPromise = buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });
    try {
      for (let i = 0; i < 50 && !(frontStarted && batchStarted); i += 1) {
        await Promise.resolve();
      }
      // Neither approval read resolves until both have started.
      expect(frontStarted).toBe(true);
      expect(batchStarted).toBe(true);
    } finally {
      frontReply.resolve({ approvalKey: KEY, command: 'front command' });
      batchReply.resolve([{ approvalKey: secondKey, command: 'followed command' }]);
    }

    const delivery = await deliveryPromise;
    expect(
      delivery.sessionCards.map(card => [card.row?.approvalKey, card.row?.permissionCommand])
    ).toEqual([
      [KEY, 'front command'],
      [secondKey, 'followed command'],
    ]);
  });

  it('starts the front approval while the followed-session query is pending', async () => {
    const gate = Promise.withResolvers<void>();
    followedGate = gate.promise;
    const front: ActiveSession = {
      id: 'ses_front',
      status: 'permission',
      title: 'Front approval',
      connectionId: 'cloud-agent',
      statusUpdatedAt: '2026-10-12T09:00:00.000Z',
      cloudAgentSessionId: CLOUD_SESSION,
    };
    const frontReply = Promise.withResolvers<{
      approvalKey: string | null;
      command: string | null;
    }>();
    let frontStarted = false;
    mockedReadApprovalKey.mockImplementation(() => {
      frontStarted = true;
      return frontReply.promise;
    });
    mockedListActiveSessions.mockResolvedValue({ sessions: [front] });
    followedRows = [{ sessionId: front.id }];
    storedRows = [{ sessionId: front.id, cloudAgentSessionId: CLOUD_SESSION }];

    const deliveryPromise = buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });
    try {
      for (let i = 0; i < 50 && !frontStarted; i += 1) {
        await Promise.resolve();
      }
      // The front approval starts even though the followed query has not settled.
      expect(frontStarted).toBe(true);
    } finally {
      gate.resolve();
      frontReply.resolve({ approvalKey: KEY, command: 'front command' });
    }

    const delivery = await deliveryPromise;
    expect(delivery.sessionCards[0]?.row).toMatchObject({
      approvalKey: KEY,
      permissionCommand: 'front command',
    });
  });

  it('loads followed facts while the front approval is pending', async () => {
    const workerReply = Promise.withResolvers<{
      approvalKey: string | null;
      command: string | null;
    }>();
    const workerStarted = Promise.withResolvers<void>();
    mockedReadApprovalKey.mockImplementationOnce(async () => {
      workerStarted.resolve();
      return await workerReply.promise;
    });
    mockedListActiveSessions.mockResolvedValue({ sessions: [waiting] });
    followedRows = [{ sessionId: 'ses_waiting' }];
    storedRows = [{ sessionId: 'ses_waiting', cloudAgentSessionId: CLOUD_SESSION }];
    cloudRows = [{ cloudAgentSessionId: CLOUD_SESSION }];
    let storedCompleted = false;
    onStoredResolved = () => {
      storedCompleted = true;
    };

    const deliveryPromise = buildGlanceableDeliveryForUser({
      userId: 'oauth/user-1',
      organizationId: null,
    });
    try {
      await workerStarted.promise;
      for (let i = 0; i < 50 && !storedCompleted; i += 1) await Promise.resolve();
      expect(storedCompleted).toBe(true);
    } finally {
      workerReply.resolve({ approvalKey: KEY, command: 'npm test' });
    }
    const delivery = await deliveryPromise;
    expect(delivery.sessionCards[0]?.row).toMatchObject({
      approvalKey: KEY,
      permissionCommand: 'npm test',
    });
  });
});
