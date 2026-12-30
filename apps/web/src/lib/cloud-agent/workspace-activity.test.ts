import { ATTENTION_STATUS_KINDS } from '@kilocode/app-shared/cloud-agent';
import {
  classifyLatestRunFailureKind,
  isLatestRunFailureStatus,
  latestRunFailureKindSqlCase,
} from '@kilocode/session-ingest-contracts';
import {
  aggregateWorkspaceActivity,
  isActiveWorkspaceSessionStatus,
  isWorkspaceAttentionStatus,
  isWorkspaceOpenRunStatus,
  isWorkspaceRunningStatus,
  isWorkspaceStatusStale,
  isWorkspaceTimestampFresh,
  selectVisibleWorkspaceGroups,
  workspaceDestination,
  workspaceRowComparator,
  workspaceStaleStatusCutoffIso,
  workspaceSessionStatus,
  workspaceStatusInSql,
  workspaceStatusKind,
  resolveStoredSessionStatus,
  workspaceStatusPriority,
  WORKSPACE_ACTIVE_STATUSES,
  WORKSPACE_ATTENTION_STATUSES,
  WORKSPACE_OPEN_RUN_STATUSES,
  WORKSPACE_RUNNING_STATUSES,
  WORKSPACE_STALE_STATUS_MS,
  type WorkspaceOrderRow,
  type WorkspaceSessionActivity,
} from './workspace-activity';

const now = Date.parse('2026-11-16T12:00:00Z');
function chat(
  sessionId: string,
  values: Partial<WorkspaceSessionActivity> = {}
): WorkspaceSessionActivity {
  return {
    sessionId,
    sessionStatus: 'idle',
    sessionStatusUpdatedAt: '2026-11-16 11:00:00+00',
    latestRunFailureKind: null,
    latestRunTerminalAt: null,
    createdAt: '2026-11-16T10:00:00Z',
    lastActivityAt: null,
    updatedAt: '2026-11-16T11:00:00Z',
    ...values,
  };
}

it('ranks running above failure, and attention above running', () => {
  const rows = [
    chat('failure', {
      createdAt: '2026-11-16T11:00:00Z',
      latestRunFailureKind: 'failed',
      latestRunTerminalAt: '2026-11-16 11:30:00+00',
    }),
    chat('running', { sessionStatus: 'busy' }),
  ];
  expect(aggregateWorkspaceActivity(rows, now)).toMatchObject({
    kind: 'running',
    sessionId: 'running',
  });
  expect(
    aggregateWorkspaceActivity([...rows, chat('attention', { sessionStatus: 'permission' })], now)
  ).toMatchObject({ kind: 'attention', sessionId: 'attention' });
});

it('only counts failure on the latest active chat', () => {
  expect(
    aggregateWorkspaceActivity(
      [
        chat('old', {
          latestRunFailureKind: 'failed',
          latestRunTerminalAt: '2026-11-16T11:30:00Z',
        }),
        chat('new', { lastActivityAt: '2026-11-16T11:45:00Z' }),
      ],
      now
    ).kind
  ).toBe('idle');
});

it('hides failure after a newer status, including idle', () => {
  expect(
    aggregateWorkspaceActivity(
      [
        chat('chat', {
          latestRunFailureKind: 'failed',
          latestRunTerminalAt: '2026-11-16T10:30:00Z',
        }),
      ],
      now
    ).kind
  ).toBe('idle');
});

it('resolves stored failure precedence from one canonical helper', () => {
  const olderFailure = {
    sessionStatus: 'idle',
    sessionStatusUpdatedAt: '2026-11-16 11:00:00+00',
    latestRunFailureKind: 'failed' as const,
    latestRunTerminalAt: '2026-11-16T10:30:00Z',
  };
  expect(resolveStoredSessionStatus(olderFailure)).toBe('idle');
  expect(workspaceSessionStatus(chat('chat', olderFailure), now)).toBe('idle');
  expect(resolveStoredSessionStatus({ ...olderFailure, latestRunTerminalAt: null })).toBe('idle');
  expect(resolveStoredSessionStatus({ ...olderFailure, sessionStatusUpdatedAt: null })).toBe(
    'failed'
  );
  expect(resolveStoredSessionStatus({ ...olderFailure, sessionStatusUpdatedAt: 'invalid' })).toBe(
    'failed'
  );
  for (const sessionStatus of ['busy', 'retry', 'question', 'permission']) {
    expect(
      resolveStoredSessionStatus({
        ...olderFailure,
        sessionStatus,
        sessionStatusUpdatedAt: null,
      })
    ).toBe(sessionStatus);
    expect(
      resolveStoredSessionStatus({
        ...olderFailure,
        sessionStatus,
        sessionStatusUpdatedAt: 'invalid',
      })
    ).toBe(sessionStatus);
  }
  expect(
    resolveStoredSessionStatus({
      ...olderFailure,
      latestRunTerminalAt: '2026-11-16 11:00:00+00',
    })
  ).toBe('failed');
});

it.each(['busy', 'retry'])('expires %s at three hours, not twenty minutes', sessionStatus => {
  expect(aggregateWorkspaceActivity([chat('chat', { sessionStatus })], now).kind).toBe('running');
  expect(
    aggregateWorkspaceActivity(
      [
        chat('chat', {
          sessionStatus,
          sessionStatusUpdatedAt: new Date(now - WORKSPACE_STALE_STATUS_MS).toISOString(),
        }),
      ],
      now
    ).kind
  ).toBe('idle');
});

it.each(['busy', 'retry'])(
  'uses the last record update when %s has no status timestamp',
  sessionStatus => {
    expect(
      aggregateWorkspaceActivity(
        [chat('chat', { sessionStatus, sessionStatusUpdatedAt: null })],
        now
      ).kind
    ).toBe('running');
    expect(
      aggregateWorkspaceActivity(
        [
          chat('chat', {
            sessionStatus,
            sessionStatusUpdatedAt: null,
            updatedAt: new Date(now - WORKSPACE_STALE_STATUS_MS).toISOString(),
          }),
        ],
        now
      ).kind
    ).toBe('idle');
  }
);

it('keeps shared latest-run failure classification, SQL, and status predicate aligned', () => {
  const cases = [
    ['failed', 'assistant_error', 'failed'],
    ['failed', null, 'failed'],
    ['interrupted', 'system_interrupt', 'system_interrupted'],
    ['interrupted', 'container_shutdown', 'system_interrupted'],
    ['interrupted', 'user_interrupt', null],
    ['interrupted', null, null],
    ['completed', null, null],
  ] as const;
  for (const [status, failureCode, expected] of cases) {
    expect(classifyLatestRunFailureKind(status, failureCode)).toBe(expected);
  }
  const sqlCase = latestRunFailureKindSqlCase('run.status', 'run.failure_code');
  for (const code of ['system_interrupt', 'container_shutdown']) {
    expect(sqlCase).toContain(`'${code}'`);
  }
  expect(isLatestRunFailureStatus('failed')).toBe(true);
  expect(isLatestRunFailureStatus('system_interrupted')).toBe(true);
  expect(isLatestRunFailureStatus('busy')).toBe(false);
});

it('uses the root folder and gives Needs you precedence', () => {
  const folders = [
    { id: 'manual', kind: 'manual', smartPreset: null },
    { id: 'needs', kind: 'smart', smartPreset: 'needs_you' as const },
  ];
  const group = {
    root: { folderId: 'manual', prState: 'open', status: null },
    layers: [{ folderId: null, prState: null, status: 'question' }],
  };
  expect(workspaceDestination(group, folders)).toEqual({ kind: 'smart', preset: 'needs_you' });
  expect(workspaceDestination({ ...group, layers: [] }, folders)).toEqual({
    kind: 'manual',
    folderId: 'manual',
  });
});

it('classifies statuses and expiry from one canonical source', () => {
  expect(WORKSPACE_ATTENTION_STATUSES).toBe(ATTENTION_STATUS_KINDS);
  expect(WORKSPACE_ATTENTION_STATUSES).toEqual(['question', 'permission']);
  expect(WORKSPACE_RUNNING_STATUSES).toEqual(['busy', 'retry']);
  expect(WORKSPACE_ACTIVE_STATUSES).toEqual(['question', 'permission', 'busy', 'retry']);
  expect(WORKSPACE_OPEN_RUN_STATUSES).toEqual(['queued', 'accepted']);
  expect(workspaceStatusInSql(WORKSPACE_RUNNING_STATUSES)).toBe("'busy', 'retry'");

  expect(isWorkspaceAttentionStatus('permission')).toBe(true);
  expect(isWorkspaceRunningStatus('retry')).toBe(true);
  expect(isWorkspaceOpenRunStatus('accepted')).toBe(true);
  expect(isWorkspaceRunningStatus('idle')).toBe(false);
  expect(workspaceStatusKind('busy')).toBe('running');
  expect(workspaceStatusKind('system_interrupted')).toBe('failed');
  expect(workspaceStatusPriority('question')).toBe(3);
  expect(workspaceStatusPriority('retry')).toBe(2);
  expect(workspaceStatusPriority('failed')).toBe(1);
  expect(workspaceStatusPriority('idle')).toBe(0);

  const cutoff = new Date(now - WORKSPACE_STALE_STATUS_MS).toISOString();
  expect(workspaceStaleStatusCutoffIso(now)).toBe(cutoff);
  expect(isWorkspaceTimestampFresh(cutoff, now)).toBe(false);
  expect(
    isWorkspaceTimestampFresh(new Date(now - WORKSPACE_STALE_STATUS_MS + 1).toISOString(), now)
  ).toBe(true);
  expect(isWorkspaceTimestampFresh(null, now)).toBe(false);

  // Attention never expires, while running rows honor statusUpdatedAt before the fallback.
  const freshUpdatedAt = new Date(now).toISOString();
  expect(isWorkspaceStatusStale('question', cutoff, freshUpdatedAt, now)).toBe(false);
  expect(isWorkspaceStatusStale('busy', cutoff, freshUpdatedAt, now)).toBe(true);
  expect(isWorkspaceStatusStale('busy', freshUpdatedAt, cutoff, now)).toBe(false);
  expect(isWorkspaceStatusStale('busy', null, cutoff, now)).toBe(true);
  expect(isActiveWorkspaceSessionStatus('question', cutoff, cutoff, now)).toBe(true);
  expect(isActiveWorkspaceSessionStatus('retry', cutoff, freshUpdatedAt, now)).toBe(false);
  expect(isActiveWorkspaceSessionStatus('retry', freshUpdatedAt, cutoff, now)).toBe(true);
  expect(isActiveWorkspaceSessionStatus('queued', freshUpdatedAt, freshUpdatedAt, now)).toBe(false);
});

it('selects the last fifty stacks by any layer activity and reports folder totals', () => {
  const groups = Array.from({ length: 501 }, (_, index) => ({
    root: {
      worktreeId: String(index),
      lastActivityAt: new Date(index * 1000).toISOString(),
      destination: { kind: 'manual' as const, folderId: 'manual' },
    },
    layers: [] as { lastActivityAt: string }[],
  }));
  expect(selectVisibleWorkspaceGroups(groups).groups.map(group => group.root.worktreeId)).toEqual(
    groups
      .slice(1)
      .toReversed()
      .map(group => group.root.worktreeId)
  );
  expect(selectVisibleWorkspaceGroups(groups).totals).toEqual({ manual: 501 });
  const ungrouped = groups.map(group => ({
    ...group,
    root: { ...group.root, destination: { kind: 'ungrouped' as const } },
  }));
  ungrouped[0].layers.push({ lastActivityAt: new Date(1_000_000).toISOString() });
  const selected = selectVisibleWorkspaceGroups(ungrouped);
  expect(selected.groups).toHaveLength(50);
  expect(selected.groups[0].root.worktreeId).toBe('0');
  expect(selected.groups[49].root.worktreeId).toBe('452');
  expect(selected.totals).toEqual({ ungrouped: 501 });
  const needsYou = groups.map(group => ({
    ...group,
    root: { ...group.root, destination: { kind: 'smart' as const, preset: 'needs_you' as const } },
  }));
  expect(selectVisibleWorkspaceGroups(needsYou).groups).toHaveLength(501);
});

it('prepares each workspace order row once per comparator', () => {
  const makeRow = (index: number) => {
    const reads = { createdAt: 0, lastActivityAt: 0 };
    const row: WorkspaceOrderRow = {
      worktreeId: String(index),
      get createdAt() {
        reads.createdAt += 1;
        return new Date(index * 1000).toISOString();
      },
      get lastActivityAt() {
        reads.lastActivityAt += 1;
        return new Date(index * 2000).toISOString();
      },
      sidebarPosition: null,
    };
    return { row, reads };
  };

  const activityRows = Array.from({ length: 32 }, (_, index) => makeRow(index));
  [...activityRows.map(entry => entry.row)].sort(workspaceRowComparator('activity'));
  for (const { reads } of activityRows) {
    expect(reads).toEqual({ createdAt: 1, lastActivityAt: 1 });
  }

  const manualRows = Array.from({ length: 32 }, (_, index) => makeRow(index));
  [...manualRows.map(entry => entry.row)].sort(workspaceRowComparator('manual'));
  for (const { reads } of manualRows) {
    expect(reads).toEqual({ createdAt: 1, lastActivityAt: 0 });
  }
});
