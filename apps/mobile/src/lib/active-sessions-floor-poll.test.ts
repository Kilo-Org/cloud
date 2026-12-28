import { describe, expect, it, vi } from 'vitest';

import { type CachedActiveSessionsData } from '@/lib/active-sessions-live';
import {
  areActiveSessionsPayloadsEqual,
  isLiveAgentsSurfaceSegments,
  LIVE_AGENTS_SURFACE_SEGMENTS,
} from '@/lib/active-sessions-floor-poll';

// The module under test imports the React hook stack (react-native AppState,
// the auth context) at module scope; the pure assertions below never run it.
vi.mock('react-native', () => ({ AppState: { currentState: 'active' } }));
vi.mock('@/lib/auth/auth-context', () => ({ useAuth: () => ({ authEpoch: 0 }) }));

type Session = CachedActiveSessionsData['sessions'][number];
type AssociatedPr = NonNullable<Session['associatedPr']>;

function makePr(overrides: Partial<AssociatedPr> = {}): AssociatedPr {
  return {
    url: 'https://github.com/Kilo-Org/cloud/pull/1',
    number: 1,
    state: 'open',
    title: 'Reconcile the poll',
    headSha: 'abc123',
    lastSyncedAt: '2026-09-22T10:00:00.000Z',
    reviewDecision: null,
    reviewDecisionPending: false,
    baseRef: null,
    stackNumber: null,
    stackPosition: null,
    stackSize: null,
    platform: 'github',
    observations: null,
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-a',
    status: 'running',
    title: 'Fix the jank',
    connectionId: 'connection-1',
    gitUrl: 'https://github.com/Kilo-Org/cloud',
    gitBranch: 'main',
    createdOnPlatform: 'cli',
    createdAt: '2026-09-22T09:00:00.000Z',
    updatedAt: '2026-09-22T09:30:00.000Z',
    lastActivityAt: '2026-09-22T09:30:00.000Z',
    statusUpdatedAt: '2026-09-22T09:30:00.000Z',
    platform: 'darwin',
    totalCostMicrodollars: 1234,
    organizationId: null,
    capabilities: { attachments: true },
    associatedPr: makePr(),
    ...overrides,
  };
}

function payload(sessions: Session[]): CachedActiveSessionsData {
  return { sessions };
}

describe('isLiveAgentsSurfaceSegments', () => {
  it.each(['(0_home)', '(2_agents)', '(3_profile)', '(4_chat)', 'share-gate'])(
    'is true for the live-agents segment %s',
    segment => {
      expect(isLiveAgentsSurfaceSegments(['(app)', '(tabs)', segment])).toBe(true);
    }
  );

  it('is true for a nested history route under the Agents tab', () => {
    expect(isLiveAgentsSurfaceSegments(['(app)', '(tabs)', '(2_agents)', 'history'])).toBe(true);
  });

  it('is true for a nested route under a tab whose badge renders the count', () => {
    expect(isLiveAgentsSurfaceSegments(['(app)', '(tabs)', '(3_profile)', 'organization'])).toBe(
      true
    );
  });

  const nonLiveSurfaceCases: [string, string[]][] = [
    ['a session opened over the tabs', ['(app)', 'agent-chat', '[session-id]']],
    ['the pr-review stack', ['(app)', 'pr-review', '[owner]', '[repo]', '[number]']],
    ['empty segments', []],
  ];
  it.each(nonLiveSurfaceCases)('is false for %s', (_label, segments) => {
    expect(isLiveAgentsSurfaceSegments(segments)).toBe(false);
  });

  it('lists exactly the surfaces documented as live consumers', () => {
    expect([...LIVE_AGENTS_SURFACE_SEGMENTS]).toEqual([
      '(0_home)',
      '(2_agents)',
      '(3_profile)',
      '(4_chat)',
      'share-gate',
    ]);
  });
});

describe('areActiveSessionsPayloadsEqual', () => {
  it('treats deep-equal payloads as equal', () => {
    expect(areActiveSessionsPayloadsEqual(payload([makeSession()]), payload([makeSession()]))).toBe(
      true
    );
  });

  it('treats the same payload reference as equal', () => {
    const current = payload([makeSession()]);
    expect(areActiveSessionsPayloadsEqual(current, current)).toBe(true);
  });

  it('does not let object key order decide equality', () => {
    const reordered: Session = {
      organizationId: null,
      associatedPr: makePr(),
      capabilities: { attachments: true },
      totalCostMicrodollars: 1234,
      platform: 'darwin',
      statusUpdatedAt: '2026-09-22T09:30:00.000Z',
      lastActivityAt: '2026-09-22T09:30:00.000Z',
      updatedAt: '2026-09-22T09:30:00.000Z',
      createdAt: '2026-09-22T09:00:00.000Z',
      createdOnPlatform: 'cli',
      gitBranch: 'main',
      gitUrl: 'https://github.com/Kilo-Org/cloud',
      connectionId: 'connection-1',
      title: 'Fix the jank',
      status: 'running',
      id: 'session-a',
    };
    expect(areActiveSessionsPayloadsEqual(payload([makeSession()]), payload([reordered]))).toBe(
      true
    );
  });

  it.each([
    ['status', { status: 'idle' }],
    ['title', { title: 'Renamed elsewhere' }],
    ['gitBranch', { gitBranch: 'feat/reconcile' }],
    ['lastActivityAt', { lastActivityAt: '2026-09-22T09:31:00.000Z' }],
    ['totalCostMicrodollars', { totalCostMicrodollars: 4321 }],
    ['scheduledAt', { scheduledAt: '2026-09-22T10:00:00.000Z' }],
    ['cloudAgentSessionId', { cloudAgentSessionId: 'cloud-session-1' }],
    ['worktreeId', { worktreeId: 'worktree-1' }],
    ['scopedRosterWorktreeId', { scopedRosterWorktreeId: 'worktree-1' }],
    ['scopedRosterFence', { scopedRosterFence: '00000000-0000-4000-8000-000000000001' }],
  ] as [string, Partial<Session>][])('reports a changed %s as different', (_field, change) => {
    expect(
      areActiveSessionsPayloadsEqual(payload([makeSession()]), payload([makeSession(change)]))
    ).toBe(false);
  });

  it('reports a changed associatedPr.number as different', () => {
    expect(
      areActiveSessionsPayloadsEqual(
        payload([makeSession()]),
        payload([makeSession({ associatedPr: makePr({ number: 2 }) })])
      )
    ).toBe(false);
  });

  it('reports a changed capabilities.attachments as different', () => {
    expect(
      areActiveSessionsPayloadsEqual(
        payload([makeSession()]),
        payload([makeSession({ capabilities: { attachments: false } })])
      )
    ).toBe(false);
  });

  const observationSummary: NonNullable<AssociatedPr['observations']> = {
    checks: { total: 1, failed: 0 },
    unresolvedThreads: 0,
    truncated: false,
  };

  it.each([
    ['baseRef', { baseRef: 'main' }],
    ['stackNumber', { stackNumber: 2 }],
    ['stackPosition', { stackPosition: 1 }],
    ['stackSize', { stackSize: 3 }],
    ['observations', { observations: { ...observationSummary, unresolvedThreads: 1 } }],
  ] as [string, Partial<AssociatedPr>][])(
    'reports changed associatedPr.%s as different',
    (_field, change) => {
      expect(
        areActiveSessionsPayloadsEqual(
          payload([makeSession()]),
          payload([makeSession({ associatedPr: makePr(change) })])
        )
      ).toBe(false);
    }
  );

  it('treats an absent optional field and an explicit undefined field as equal', () => {
    const withoutKey: Session = makeSession();
    const withUndefinedKey: Session = { ...makeSession(), scheduledAt: undefined };
    expect(areActiveSessionsPayloadsEqual(payload([withoutKey]), payload([withUndefinedKey]))).toBe(
      true
    );
  });

  it('compares reordered nested keys equally but nested array order differently', () => {
    const current = makeSession({
      associatedPr: makePr({
        observations: { ...observationSummary, unavailable: ['checks', 'statuses'] },
      }),
    });
    const reorderedPr = {
      observations: { unavailable: ['checks', 'statuses'], ...observationSummary },
      platform: 'github',
      stackSize: null,
      stackPosition: null,
      stackNumber: null,
      baseRef: null,
      reviewDecisionPending: false,
      reviewDecision: null,
      lastSyncedAt: '2026-09-22T10:00:00.000Z',
      headSha: 'abc123',
      title: 'Reconcile the poll',
      state: 'open',
      number: 1,
      url: 'https://github.com/Kilo-Org/cloud/pull/1',
    } satisfies AssociatedPr;
    expect(
      areActiveSessionsPayloadsEqual(
        payload([current]),
        payload([makeSession({ associatedPr: reorderedPr })])
      )
    ).toBe(true);
    expect(
      areActiveSessionsPayloadsEqual(
        payload([
          makeSession({
            associatedPr: makePr({
              observations: { ...observationSummary, unavailable: ['checks', 'statuses'] },
            }),
          }),
        ]),
        payload([
          makeSession({
            associatedPr: makePr({
              observations: { ...observationSummary, unavailable: ['statuses', 'checks'] },
            }),
          }),
        ])
      )
    ).toBe(false);
  });

  it('reports a dropped associatedPr as different', () => {
    expect(
      areActiveSessionsPayloadsEqual(
        payload([makeSession()]),
        payload([makeSession({ associatedPr: undefined })])
      )
    ).toBe(false);
  });

  it('reports an extra session as different', () => {
    expect(
      areActiveSessionsPayloadsEqual(
        payload([makeSession()]),
        payload([makeSession(), makeSession({ id: 'session-b' })])
      )
    ).toBe(false);
  });

  it('reports a missing session as different', () => {
    expect(
      areActiveSessionsPayloadsEqual(
        payload([makeSession(), makeSession({ id: 'session-b' })]),
        payload([makeSession()])
      )
    ).toBe(false);
  });

  it('reports a reordered array as different', () => {
    const first = makeSession();
    const second = makeSession({ id: 'session-b' });
    expect(areActiveSessionsPayloadsEqual(payload([first, second]), payload([second, first]))).toBe(
      false
    );
  });

  it('does not mutate either payload', () => {
    const current = payload([makeSession()]);
    const next = payload([makeSession({ associatedPr: makePr({ number: 2 }) })]);
    const currentSnapshot = JSON.stringify(current);
    const nextSnapshot = JSON.stringify(next);
    areActiveSessionsPayloadsEqual(current, next);
    expect(JSON.stringify(current)).toBe(currentSnapshot);
    expect(JSON.stringify(next)).toBe(nextSnapshot);
  });
});
