import {
  classifyLatestRunFailureKind,
  isLatestRunFailureStatus,
  latestRunFailureKindSqlCase,
} from '@kilocode/session-ingest-contracts';
import {
  aggregateWorkspaceActivity,
  isWorkspaceActiveStatus,
  isWorkspaceAttentionStatus,
  isWorkspaceRunningStatus,
  isWorkspaceStatusStale,
  selectVisibleWorkspaceGroups,
  workspaceDestination,
  workspaceSessionStatus,
  workspaceStatusPriority,
  WORKSPACE_ACTIVE_STATUSES,
  WORKSPACE_ATTENTION_STATUSES,
  WORKSPACE_RUNNING_STATUSES,
  WORKSPACE_STALE_STATUS_MS,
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

it('defines the shared status sets and priority ordering', () => {
  expect(WORKSPACE_ATTENTION_STATUSES).toEqual(['question', 'permission']);
  expect(WORKSPACE_RUNNING_STATUSES).toEqual(['busy', 'retry']);
  expect(WORKSPACE_ACTIVE_STATUSES).toEqual(['question', 'permission', 'busy', 'retry']);
  for (const status of WORKSPACE_ATTENTION_STATUSES) {
    expect(isWorkspaceAttentionStatus(status)).toBe(true);
    expect(isWorkspaceRunningStatus(status)).toBe(false);
    expect(isWorkspaceActiveStatus(status)).toBe(true);
    expect(workspaceStatusPriority(status)).toBe(3);
  }
  for (const status of WORKSPACE_RUNNING_STATUSES) {
    expect(isWorkspaceAttentionStatus(status)).toBe(false);
    expect(isWorkspaceRunningStatus(status)).toBe(true);
    expect(isWorkspaceActiveStatus(status)).toBe(true);
    expect(workspaceStatusPriority(status)).toBe(2);
  }
  expect(isWorkspaceActiveStatus('failed')).toBe(false);
  expect(workspaceStatusPriority('failed')).toBe(1);
  expect(workspaceStatusPriority('system_interrupted')).toBe(1);
  expect(workspaceStatusPriority('idle')).toBe(0);
  expect(workspaceStatusPriority(null)).toBe(0);
});

it('expires only running statuses at exactly three hours using the updatedAt fallback', () => {
  const cutoff = new Date(now - WORKSPACE_STALE_STATUS_MS).toISOString();
  for (const sessionStatus of WORKSPACE_RUNNING_STATUSES) {
    expect(
      isWorkspaceStatusStale(
        { sessionStatus, sessionStatusUpdatedAt: null, updatedAt: cutoff },
        now
      )
    ).toBe(true);
    expect(
      isWorkspaceStatusStale(
        {
          sessionStatus,
          sessionStatusUpdatedAt: null,
          updatedAt: new Date(now - WORKSPACE_STALE_STATUS_MS + 1).toISOString(),
        },
        now
      )
    ).toBe(false);
    expect(
      isWorkspaceStatusStale(
        { sessionStatus, sessionStatusUpdatedAt: cutoff, updatedAt: new Date(now).toISOString() },
        now
      )
    ).toBe(true);
  }
  for (const sessionStatus of WORKSPACE_ATTENTION_STATUSES) {
    expect(
      isWorkspaceStatusStale(
        { sessionStatus, sessionStatusUpdatedAt: cutoff, updatedAt: cutoff },
        now
      )
    ).toBe(false);
  }
  expect(
    isWorkspaceStatusStale(
      { sessionStatus: 'idle', sessionStatusUpdatedAt: null, updatedAt: cutoff },
      now
    )
  ).toBe(false);
  expect(
    isWorkspaceStatusStale(
      { sessionStatus: 'busy', sessionStatusUpdatedAt: null, updatedAt: null },
      now
    )
  ).toBe(true);
});

it('resolves one visible status and suppresses superseded failures', () => {
  const base = {
    sessionStatusUpdatedAt: '2026-11-16T11:00:00Z',
    latestRunFailureKind: null,
    latestRunTerminalAt: null,
    updatedAt: '2026-11-16T11:00:00Z',
  } as const;
  expect(
    workspaceSessionStatus(
      {
        ...base,
        sessionStatus: 'idle',
        latestRunFailureKind: 'failed',
        latestRunTerminalAt: '2026-11-16T10:30:00Z',
      },
      now
    )
  ).toBe('idle');
  expect(
    workspaceSessionStatus(
      {
        ...base,
        sessionStatus: 'busy',
        sessionStatusUpdatedAt: null,
        updatedAt: new Date(now - 1000).toISOString(),
        latestRunFailureKind: 'failed',
        latestRunTerminalAt: null,
      },
      now
    )
  ).toBe('busy');
  expect(
    workspaceSessionStatus(
      {
        ...base,
        sessionStatus: 'idle',
        latestRunFailureKind: 'failed',
        latestRunTerminalAt: '2026-11-16T11:30:00Z',
      },
      now
    )
  ).toBe('failed');
  expect(
    workspaceSessionStatus(
      {
        ...base,
        sessionStatus: 'retry',
        sessionStatusUpdatedAt: new Date(now - WORKSPACE_STALE_STATUS_MS).toISOString(),
        updatedAt: new Date(now - WORKSPACE_STALE_STATUS_MS).toISOString(),
      },
      now
    )
  ).toBeNull();
});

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
