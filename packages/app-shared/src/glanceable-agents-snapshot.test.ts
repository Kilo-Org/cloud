import { describe, expect, it } from 'vitest';

import {
  buildGlanceableSnapshot,
  buildOpaqueScopeKey,
  countGlanceableApprovals,
  countGlanceableSessions,
  GLANCEABLE_SNAPSHOT_EXPIRY_MS,
  GLANCEABLE_STATUS_KIND_RANK,
  glanceableAgentsSnapshotSchema,
  glanceableStatusKind,
  hasSameGlanceableSnapshotContent,
  isEligibleGlanceableWork,
  isIdleOnlyGlanceableWork,
  isStartableGlanceableWork,
  newestGlanceableResult,
  oldestNeedsInputSince,
  pickFrontApprovableSession,
  primaryGlanceableStatusKind,
  rankApprovableSessions,
  sameGlanceableAgentsSnapshot,
  SESSION_CARD_FINISHED_DISMISS_MS,
  selectGlanceableWaitingSession,
  SESSION_LIVE_ACTIVITY_NAME,
  sessionCardSourceSchema,
  shouldDiscardGlanceableRevision,
  soonestScheduledAt,
} from './glanceable-agents-snapshot';
import { parseTimestamp } from './utils';

const NOW = 1_750_000_000_000;

describe('session card wire contract', () => {
  const KEY = 'a'.repeat(64);
  const row = {
    title: 'Fix login',
    status: 'busy',
    statusUpdatedAt: '2026-10-12T09:00:00.000Z',
    scheduledAt: null,
    approvalKey: null,
  };

  it('parses the full producer shape and preserves optional fields', () => {
    const source = {
      sessionId: 'ses_1',
      row: {
        ...row,
        approvalKey: KEY,
        summary: null,
        permissionCommand: 'pnpm test',
        lastActivityAt: '2026-10-12T09:59:00.000Z',
        costMicrodollars: 12,
        startedAt: '2026-10-12T08:00:00.000Z',
        prOpened: true,
      },
    };
    expect(sessionCardSourceSchema.parse(source)).toEqual(source);
    expect(sessionCardSourceSchema.parse({ sessionId: 'ses_1', row })).toEqual({
      sessionId: 'ses_1',
      row,
    });
    expect(sessionCardSourceSchema.parse({ sessionId: 'ses_1', row: null })).toEqual({
      sessionId: 'ses_1',
      row: null,
    });
  });

  it('rejects malformed approval keys and overlong permission commands', () => {
    expect(
      sessionCardSourceSchema.safeParse({
        sessionId: 'ses_1',
        row: { ...row, approvalKey: 'not-a-key' },
      }).success
    ).toBe(false);
    expect(
      sessionCardSourceSchema.safeParse({
        sessionId: 'ses_1',
        row: { ...row, permissionCommand: 'x'.repeat(61) },
      }).success
    ).toBe(false);
    expect(sessionCardSourceSchema.safeParse({ sessionId: '', row: null }).success).toBe(false);
  });

  it('pins the shared card name and dismissal window', () => {
    expect(SESSION_LIVE_ACTIVITY_NAME).toBe('SessionLiveActivity');
    expect(SESSION_CARD_FINISHED_DISMISS_MS).toBe(15 * 60_000);
  });
});

describe('status kind presentation rank', () => {
  it('ranks needs-input, running, scheduled, then idle and picks the first positive count', () => {
    expect(GLANCEABLE_STATUS_KIND_RANK).toEqual(['needsInput', 'running', 'scheduled', 'idle']);
    expect(primaryGlanceableStatusKind({ running: 1, needsInput: 1, idle: 1, scheduled: 1 })).toBe(
      'needsInput'
    );
    expect(primaryGlanceableStatusKind({ running: 1, needsInput: 0, idle: 1, scheduled: 1 })).toBe(
      'running'
    );
    expect(primaryGlanceableStatusKind({ running: 0, needsInput: 0, idle: 1, scheduled: 1 })).toBe(
      'scheduled'
    );
    expect(primaryGlanceableStatusKind({ running: 0, needsInput: 0, idle: 1, scheduled: 0 })).toBe(
      'idle'
    );
    expect(
      primaryGlanceableStatusKind({ running: 0, needsInput: 0, idle: 0, scheduled: 0 })
    ).toBeNull();
  });
});

describe('countGlanceableSessions', () => {
  it('maps busy to running, question/permission/retry to needs-input, idle to idle', () => {
    const counts = countGlanceableSessions([
      { status: 'busy' },
      { status: 'busy' },
      { status: 'question' },
      { status: 'permission' },
      { status: 'permission' },
      { status: 'retry' },
      { status: 'idle' },
      { status: 'idle' },
    ]);
    expect(counts).toEqual({ running: 2, needsInput: 4, idle: 2, scheduled: 0 });
  });

  it('counts Cloud Agent-shaped and CLI-shaped rows together on status alone', () => {
    const cloudRow = { status: 'busy', kind: 'cloud-agent' };
    const cliRow = { status: 'retry', connectionId: 'cli-1' };
    expect(countGlanceableSessions([cloudRow, cliRow])).toEqual({
      running: 1,
      needsInput: 1,
      idle: 0,
      scheduled: 0,
    });
  });

  it('counts idle-only sessions as idle', () => {
    expect(countGlanceableSessions([{ status: 'idle' }, { status: 'idle' }])).toEqual({
      running: 0,
      needsInput: 0,
      idle: 2,
      scheduled: 0,
    });
  });

  it('counts a scheduled row as scheduled, not idle or running', () => {
    expect(
      countGlanceableSessions([
        { status: 'scheduled', scheduledAt: '2026-09-24T09:00:00.000Z' },
        { status: 'scheduled' },
      ])
    ).toEqual({ running: 0, needsInput: 0, idle: 0, scheduled: 2 });
  });

  it('counts completed, failed, unknown, and empty statuses as running', () => {
    expect(
      countGlanceableSessions([
        { status: 'completed' },
        { status: 'failed' },
        { status: 'mystery' },
        { status: '' },
      ])
    ).toEqual({ running: 4, needsInput: 0, idle: 0, scheduled: 0 });
  });
});

describe('countGlanceableApprovals', () => {
  const cases = [
    {
      label: 'permission-only',
      sessions: [{ status: 'permission' }],
      approvals: 1,
      counts: { running: 0, needsInput: 1, idle: 0, scheduled: 0 },
    },
    {
      label: 'question-only',
      sessions: [{ status: 'question' }],
      approvals: 0,
      counts: { running: 0, needsInput: 1, idle: 0, scheduled: 0 },
    },
    {
      label: 'retry-only',
      sessions: [{ status: 'retry' }],
      approvals: 0,
      counts: { running: 0, needsInput: 1, idle: 0, scheduled: 0 },
    },
    {
      label: 'mixed',
      sessions: [
        { status: 'busy' },
        { status: 'question' },
        { status: 'permission' },
        { status: 'retry' },
        { status: 'idle' },
      ],
      approvals: 1,
      counts: { running: 1, needsInput: 3, idle: 1, scheduled: 0 },
    },
  ] as const;

  it.each(cases)(
    'counts $label as $approvals approvable while every existing count is unchanged',
    ({ sessions, approvals, counts }) => {
      // Narrower than needsInput: only a permission can be approved without
      // choosing an option, so question and retry must not move this count.
      expect(countGlanceableApprovals(sessions)).toBe(approvals);
      expect(countGlanceableSessions(sessions)).toEqual(counts);
    }
  );

  it('counts each permission row and ignores every other status', () => {
    expect(
      countGlanceableApprovals([
        { status: 'busy' },
        { status: 'permission' },
        { status: 'permission' },
        { status: 'question' },
        { status: 'retry' },
        { status: 'idle' },
        { status: 'mystery' },
      ])
    ).toBe(2);
    expect(countGlanceableApprovals([])).toBe(0);
  });
});

describe('glanceableStatusKind', () => {
  // The one matrix every glanceable sink reads — the platform-specific sinks
  // (iOS Live Activity, Android widget) all consume these counts and kinds.
  it('maps busy, starting, unknown, and empty to running', () => {
    expect(glanceableStatusKind('busy')).toBe('running');
    expect(glanceableStatusKind('starting')).toBe('running');
    expect(glanceableStatusKind('mystery')).toBe('running');
    expect(glanceableStatusKind('')).toBe('running');
  });

  it('maps question/permission/retry to needsInput', () => {
    expect(glanceableStatusKind('question')).toBe('needsInput');
    expect(glanceableStatusKind('permission')).toBe('needsInput');
    expect(glanceableStatusKind('retry')).toBe('needsInput');
  });

  it('maps idle to idle', () => {
    expect(glanceableStatusKind('idle')).toBe('idle');
  });

  it('maps the literal scheduled status to scheduled', () => {
    expect(glanceableStatusKind('scheduled')).toBe('scheduled');
  });

  it('maps an unknown status kind to running, never idle', () => {
    expect(glanceableStatusKind('mystery')).toBe('running');
    expect(glanceableStatusKind('mystery')).not.toBe('idle');
    expect(glanceableStatusKind('')).toBe('running');
    expect(glanceableStatusKind('')).not.toBe('idle');
  });
});

describe('buildOpaqueScopeKey', () => {
  it('is stable for the same input and never returns the raw ids', () => {
    const a = buildOpaqueScopeKey({ userId: 'oauth/user-1', organizationId: 'org-9' });
    const b = buildOpaqueScopeKey({ userId: 'oauth/user-1', organizationId: 'org-9' });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}$/);
    expect(a).not.toContain('oauth/user-1');
    expect(a).not.toContain('org-9');
  });

  it('differs when the user or organization differs', () => {
    const personal = buildOpaqueScopeKey({ userId: 'u1', organizationId: null });
    const org = buildOpaqueScopeKey({ userId: 'u1', organizationId: 'org-1' });
    const otherUser = buildOpaqueScopeKey({ userId: 'u2', organizationId: 'org-1' });
    expect(new Set([personal, org, otherUser]).size).toBe(3);
  });
});

describe('buildGlanceableSnapshot', () => {
  it('increases revision and marks expiry 8 hours after updatedAt', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'oauth/user-1',
      organizationId: 'org-9',
      now: NOW,
    });
    expect(snapshot.revision).toBe(1);
    expect(snapshot.status).toBe('happy');
    expect(snapshot.running).toBe(1);
    expect(Date.parse(snapshot.expiresAt) - Date.parse(snapshot.updatedAt)).toBe(
      GLANCEABLE_SNAPSHOT_EXPIRY_MS
    );
  });

  it('keeps revision monotonic and reports the oldest wait from the rows', () => {
    const waitedLonger = new Date(NOW - 600_000).toISOString();
    const first = buildGlanceableSnapshot({
      sessions: [{ status: 'question', statusUpdatedAt: waitedLonger }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    const second = buildGlanceableSnapshot({
      sessions: [
        { status: 'busy' },
        { status: 'question', statusUpdatedAt: waitedLonger },
        { status: 'permission', statusUpdatedAt: new Date(NOW - 1000).toISOString() },
      ],
      userId: 'u1',
      organizationId: null,
      now: NOW + 5000,
      previousRevision: first.revision,
    });
    expect(second.revision).toBe(first.revision + 1);
    expect(second.needsInput).toBe(2);
    // Read from the rows every build, so a later revision still reports the
    // oldest wait rather than a value latched at the first eligible emit.
    expect(second.needsInputSince).toBe(waitedLonger);
  });

  it('clears needsInputSince when no session is connected', () => {
    const snapshot = buildGlanceableSnapshot({
      // No rows at all: with the total status map every row counts as
      // something (unknown counts as running), so only an empty list is
      // "nothing connected".
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW,
      previousRevision: 3,
    });
    expect(snapshot.status).toBe('empty');
    expect(snapshot.needsInputSince).toBeNull();
    expect(snapshot.revision).toBe(4);
  });

  it('reports no wait while work runs but nothing needs input', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [
        { status: 'busy', statusUpdatedAt: new Date(NOW - 900_000).toISOString() },
        { status: 'idle', statusUpdatedAt: new Date(NOW - 900_000).toISOString() },
      ],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(snapshot.status).toBe('happy');
    expect(snapshot.needsInputSince).toBeNull();
  });

  it('produces the approvable permission count next to needsInput', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'permission' }, { status: 'question' }, { status: 'permission' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(snapshot.needsApproval).toBe(2);
    // The narrower approval count never changes the needs-input total.
    expect(snapshot.needsInput).toBe(3);
  });

  it('parses with and without needsApproval, since an older producer omits it', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'permission' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(glanceableAgentsSnapshotSchema.safeParse(snapshot).success).toBe(true);
    const { needsApproval: _needsApproval, ...withoutCount } = snapshot;
    // The parse fills the zero, so every reader downstream sees a total count.
    expect(glanceableAgentsSnapshotSchema.parse(withoutCount).needsApproval).toBe(0);
  });

  // The release before the newest-result fact wrote schema version 1 records
  // without these two keys. A parse that rejects them would drop the last
  // counts from a widget that survived the app upgrade, so the fact must parse
  // as absent and default to null.
  it('parses a version-1 record written before the newest-result fields existed', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'question', statusUpdatedAt: new Date(NOW - 60_000).toISOString() }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    const { newestResultKind: _kind, newestResultAt: _at, ...previousRelease } = snapshot;

    const result = glanceableAgentsSnapshotSchema.safeParse(previousRelease);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.newestResultKind).toBeNull();
      expect(result.data.newestResultAt).toBeNull();
    }
  });

  // The newest-result pair answers one question: which agent changed state,
  // and when. A body that sets one field without the other describes a line no
  // card can draw, so the parse refuses it at `newestResultAt`.
  it('refuses a newest-result kind with no instant', () => {
    const paired = buildGlanceableSnapshot({
      sessions: [{ status: 'busy', statusUpdatedAt: new Date(NOW - 60_000).toISOString() }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(paired.newestResultKind).toBe('running');

    const result = glanceableAgentsSnapshotSchema.safeParse({
      ...paired,
      newestResultAt: null,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map(issue => issue.path)).toEqual([['newestResultAt']]);
    }
  });

  it('refuses a newest-result instant with no kind', () => {
    const paired = buildGlanceableSnapshot({
      sessions: [{ status: 'busy', statusUpdatedAt: new Date(NOW - 60_000).toISOString() }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(paired.newestResultAt).not.toBeNull();

    const result = glanceableAgentsSnapshotSchema.safeParse({
      ...paired,
      newestResultKind: null,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map(issue => issue.path)).toEqual([['newestResultAt']]);
    }
  });

  it('parses a snapshot whose rows carried no status timestamp as a null pair', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }, { status: 'idle' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });

    const result = glanceableAgentsSnapshotSchema.safeParse(snapshot);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.newestResultKind).toBeNull();
      expect(result.data.newestResultAt).toBeNull();
    }
  });

  it('parses a version-1 record written before the scheduled fields existed', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    const { scheduled: _scheduled, scheduledAt: _scheduledAt, ...previousRelease } = snapshot;

    const result = glanceableAgentsSnapshotSchema.safeParse(previousRelease);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scheduled).toBe(0);
      expect(result.data.scheduledAt).toBeNull();
    }
  });

  it('fills scheduled from the rows and scheduledAt as the soonest wake', () => {
    const later = new Date(NOW + 3_600_000).toISOString();
    const sooner = new Date(NOW + 600_000).toISOString();
    const snapshot = buildGlanceableSnapshot({
      sessions: [
        { status: 'scheduled', scheduledAt: later },
        { status: 'busy' },
        { status: 'scheduled', scheduledAt: sooner },
      ],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(snapshot.scheduled).toBe(2);
    expect(snapshot.scheduledAt).toBe(sooner);
    expect(snapshot.running).toBe(1);
    expect(isEligibleGlanceableWork(snapshot)).toBe(true);
    expect(isStartableGlanceableWork(snapshot)).toBe(true);
  });

  it('yields scheduledAt null when a scheduled row carries no wake time', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'scheduled' }, { status: 'scheduled', scheduledAt: 'not a date' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(snapshot.scheduled).toBe(2);
    expect(snapshot.scheduledAt).toBeNull();
    expect(snapshot.status).toBe('happy');
  });

  it('sets organizationBound only for a non-empty organization id', () => {
    const personal = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    const org = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: 'org-9',
      now: NOW,
    });
    expect(personal.organizationBound).toBe(false);
    expect(org.organizationBound).toBe(true);
  });

  it('reads an empty organization id as the personal scope', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: '',
      now: NOW,
    });
    expect(snapshot.organizationBound).toBe(false);
    expect(snapshot.scopeKey).toBe(buildOpaqueScopeKey({ userId: 'u1', organizationId: null }));
  });

  it('honours a status override and omits accountEpoch when absent', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW,
      status: 'waiting',
    });
    expect(snapshot.status).toBe('waiting');
    expect('accountEpoch' in snapshot).toBe(false);
  });

  it('carries exactly the newest row kind and ISO timestamp', () => {
    const newestAt = new Date(NOW - 2000).toISOString();
    const snapshot = buildGlanceableSnapshot({
      sessions: [
        { status: 'idle', statusUpdatedAt: new Date(NOW - 900_000).toISOString() },
        { status: 'question', statusUpdatedAt: newestAt },
        { status: 'busy', statusUpdatedAt: new Date(NOW - 500_000).toISOString() },
      ],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    // The newest change is the question, not the aggregate counts: the footer
    // reads exactly this row's kind and timestamp.
    expect(snapshot.newestResultKind).toBe('needsInput');
    expect(snapshot.newestResultAt).toBe(newestAt);
  });

  it('nulls the newest fact when no row carries a timestamp', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }, { status: 'idle' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(snapshot.newestResultKind).toBeNull();
    expect(snapshot.newestResultAt).toBeNull();
  });

  it('serializes without any forbidden fixture', () => {
    const rows = [
      {
        status: 'busy',
        title: 'Secret prompt',
        gitUrl: 'github.com/acme/repo',
        id: 'ses_raw_1',
        statusUpdatedAt: '2026-01-01T00:00:00.000Z',
      },
      { status: 'question', organizationName: 'Acme Org' },
    ];
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'oauth/user-1',
      organizationId: 'org-9',
      now: NOW,
    });
    // The newest fact carries the kind and the timestamp, nothing else.
    expect(snapshot.newestResultKind).toBe('running');
    expect(snapshot.newestResultAt).toBe('2026-01-01T00:00:00.000Z');
    const json = JSON.stringify(snapshot);
    expect(json).not.toContain('Secret prompt');
    expect(json).not.toContain('Acme Org');
    expect(json).not.toContain('github.com/acme/repo');
    expect(json).not.toContain('ses_raw_1');
    expect(json).not.toContain('oauth/user-1');
    expect(json).not.toContain('org-9');
  });
});

describe('isEligibleGlanceableWork and revision discard', () => {
  it('reports eligibility from the four counts', () => {
    const empty = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    const busy = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    const scheduled = buildGlanceableSnapshot({
      sessions: [{ status: 'scheduled' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(isEligibleGlanceableWork(empty)).toBe(false);
    expect(isEligibleGlanceableWork(busy)).toBe(true);
    expect(isEligibleGlanceableWork(scheduled)).toBe(true);
    expect(isStartableGlanceableWork(scheduled)).toBe(true);
    expect(isStartableGlanceableWork(empty)).toBe(false);
  });

  it('discards a lower revision and an older updatedAt at equal revision', () => {
    const current = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
      previousRevision: 4,
    });
    const lowerRevision = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW + 10_000,
      previousRevision: 3,
    });
    const olderAtEqualRevision = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW - 5000,
      previousRevision: 4,
    });
    const newerAtEqualRevision = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW + 15_000,
      previousRevision: 4,
    });
    expect(shouldDiscardGlanceableRevision(lowerRevision, current)).toBe(true);
    expect(shouldDiscardGlanceableRevision(olderAtEqualRevision, current)).toBe(true);
    expect(shouldDiscardGlanceableRevision(newerAtEqualRevision, current)).toBe(false);
  });

  it('orders a same-revision offset-form timestamp chronologically, not lexicographically', () => {
    const current = {
      ...buildGlanceableSnapshot({
        sessions: [{ status: 'busy' }],
        userId: 'u1',
        organizationId: null,
        now: NOW,
        previousRevision: 4,
      }),
      updatedAt: '2026-11-18T09:00:00.000Z',
    };
    // 01:00-11:00 parses to 12:00Z — 3 h NEWER than the current 09:00Z — yet
    // its string sorts before. The parsed-instant tie must keep it; the old
    // raw-string tie discarded it, and the reverse comparison had the same
    // bug the other way round.
    const incoming = {
      ...buildGlanceableSnapshot({
        sessions: [{ status: 'busy' }],
        userId: 'u1',
        organizationId: null,
        now: NOW,
        previousRevision: 4,
      }),
      updatedAt: '2026-11-18T01:00:00.000-11:00',
    };
    expect(incoming.revision).toBe(current.revision);
    // Guard the fixture: the incoming instant really is later.
    expect(Date.parse(incoming.updatedAt)).toBe(Date.parse('2026-11-18T12:00:00.000Z'));
    expect(incoming.updatedAt < current.updatedAt).toBe(true);
    expect(shouldDiscardGlanceableRevision(incoming, current)).toBe(false);
    expect(shouldDiscardGlanceableRevision(current, incoming)).toBe(true);
  });

  it('falls back to the raw string comparison when either updatedAt does not parse', () => {
    const current = {
      ...buildGlanceableSnapshot({
        sessions: [{ status: 'busy' }],
        userId: 'u1',
        organizationId: null,
        now: NOW,
        previousRevision: 4,
      }),
      updatedAt: '2026-11-18T09:00:00.000Z',
    };
    // 'garbage' parses to no instant, so the raw strings decide. 'g' (0x67)
    // sorts after '2' (0x32), so the fallback reads 'garbage' as newer in
    // both directions, the same verdict the old rule returned.
    const unparseable = {
      ...buildGlanceableSnapshot({
        sessions: [{ status: 'busy' }],
        userId: 'u1',
        organizationId: null,
        now: NOW,
        previousRevision: 4,
      }),
      updatedAt: 'garbage',
    };
    expect(unparseable.revision).toBe(current.revision);
    expect(shouldDiscardGlanceableRevision(unparseable, current)).toBe(false);
    expect(shouldDiscardGlanceableRevision(current, unparseable)).toBe(true);
  });
});

describe('isIdleOnlyGlanceableWork', () => {
  // The predicate takes the counts shape, so a caller holding only counts (the
  // followed-session counts, for example) states the rule without building a
  // snapshot. Idle work keeps a card alive; nothing else may raise one.
  it('reads idle-only from a bare counts object', () => {
    expect(isIdleOnlyGlanceableWork({ running: 0, needsInput: 0, idle: 2, scheduled: 0 })).toBe(
      true
    );
    expect(isIdleOnlyGlanceableWork({ running: 1, needsInput: 0, idle: 2, scheduled: 0 })).toBe(
      false
    );
    expect(isIdleOnlyGlanceableWork({ running: 0, needsInput: 0, idle: 0, scheduled: 1 })).toBe(
      false
    );
    expect(isIdleOnlyGlanceableWork({ running: 0, needsInput: 0, idle: 0, scheduled: 0 })).toBe(
      false
    );
  });
});

describe('oldestNeedsInputSince', () => {
  const at = (ms: number) => new Date(NOW - ms).toISOString();

  it('returns the earliest wait among the needs-input rows', () => {
    expect(
      oldestNeedsInputSince([
        { status: 'question', statusUpdatedAt: at(60_000) },
        { status: 'retry', statusUpdatedAt: at(600_000) },
        { status: 'permission', statusUpdatedAt: at(120_000) },
      ])
    ).toBe(at(600_000));
  });

  it('ignores a row that does not need input, however old', () => {
    expect(
      oldestNeedsInputSince([
        { status: 'busy', statusUpdatedAt: at(9_000_000) },
        { status: 'idle', statusUpdatedAt: at(8_000_000) },
        { status: 'question', statusUpdatedAt: at(1000) },
      ])
    ).toBe(at(1000));
  });

  it('skips a missing or unparseable timestamp instead of reporting now', () => {
    expect(oldestNeedsInputSince([{ status: 'question' }])).toBeNull();
    expect(
      oldestNeedsInputSince([{ status: 'question', statusUpdatedAt: 'not a date' }])
    ).toBeNull();
    expect(
      oldestNeedsInputSince([
        { status: 'question', statusUpdatedAt: 'not a date' },
        { status: 'question', statusUpdatedAt: at(300_000) },
      ])
    ).toBe(at(300_000));
    // A producer that serializes an absent value reads the same as one that
    // omits it: null, absent and unparseable are one outcome for the reader.
    expect(oldestNeedsInputSince([{ status: 'question', statusUpdatedAt: null }])).toBeNull();
  });

  it('returns null when nothing needs input', () => {
    expect(oldestNeedsInputSince([{ status: 'busy', statusUpdatedAt: at(1000) }])).toBeNull();
    expect(oldestNeedsInputSince([])).toBeNull();
  });
});

describe('newestGlanceableResult', () => {
  const at = (ms: number) => new Date(NOW - ms).toISOString();

  it('returns the newest status change across all rows', () => {
    expect(
      newestGlanceableResult([
        { status: 'busy', statusUpdatedAt: at(600_000) },
        { status: 'question', statusUpdatedAt: at(1000) },
        { status: 'idle', statusUpdatedAt: at(120_000) },
      ])
    ).toEqual({ kind: 'needsInput', at: at(1000) });
  });

  it('ignores a row with no timestamp, however new its status looks', () => {
    expect(
      newestGlanceableResult([
        { status: 'question' },
        { status: 'busy', statusUpdatedAt: at(900_000) },
      ])
    ).toEqual({ kind: 'running', at: at(900_000) });
  });

  it('maps the newest row through the shared status vocabulary', () => {
    const cases = [
      ['question', 'needsInput'],
      ['permission', 'needsInput'],
      ['retry', 'needsInput'],
      ['busy', 'running'],
      // Completed folds into running, the same fold the counts use, so the
      // newest-result line can never disagree with the row above it.
      ['completed', 'running'],
      ['idle', 'idle'],
      ['scheduled', 'scheduled'],
    ] as const;
    for (const [status, kind] of cases) {
      expect(newestGlanceableResult([{ status, statusUpdatedAt: at(1000) }])).toEqual({
        kind,
        at: at(1000),
      });
    }
  });

  it('returns null when no row carries a usable timestamp', () => {
    expect(newestGlanceableResult([{ status: 'busy' }, { status: 'question' }])).toBeNull();
    expect(
      newestGlanceableResult([
        { status: 'busy', statusUpdatedAt: 'not a date' },
        { status: 'idle', statusUpdatedAt: '' },
      ])
    ).toBeNull();
  });

  it('skips an unparseable timestamp while keeping a parseable one', () => {
    expect(
      newestGlanceableResult([
        { status: 'question', statusUpdatedAt: 'not a date' },
        { status: 'busy', statusUpdatedAt: at(300_000) },
      ])
    ).toEqual({ kind: 'running', at: at(300_000) });
  });

  it('returns null for an empty session list', () => {
    expect(newestGlanceableResult([])).toBeNull();
  });
});

describe('extreme timestamp ties', () => {
  // A tie can only change an aggregate whose result carries more than the
  // instant. The newest-result kind is read from the winning row, so the first
  // row of a tie must win: only a strictly later value replaces the winner.
  // The two ISO-returning aggregates serialise whichever tied row wins to the
  // same string, so no assertion on them can distinguish the tie-break.
  const instant = new Date(NOW).toISOString();

  it('takes the newest-result kind from the first row of a tie', () => {
    expect(
      newestGlanceableResult([
        { status: 'permission', statusUpdatedAt: instant },
        { status: 'busy', statusUpdatedAt: instant },
      ])
    ).toEqual({ kind: 'needsInput', at: instant });
  });
});

describe('session timestamp parsing', () => {
  // A producer can hand the rows a PostgreSQL timestamp rather than ISO 8601,
  // and Hermes cannot parse that form, so every helper reads the instant
  // through the shared parser and reports it as ISO 8601.
  const postgres = '2026-03-16 15:21:40.957+00';

  it('orders the oldest wait by a PostgreSQL timestamp and reports it as ISO', () => {
    expect(
      oldestNeedsInputSince([
        { status: 'permission', statusUpdatedAt: '2026-03-16 15:00:00+00' },
        { status: 'question', statusUpdatedAt: postgres },
      ])
    ).toBe('2026-03-16T15:00:00.000Z');
  });

  it('picks the soonest wake from PostgreSQL timestamps and reports it as ISO', () => {
    expect(
      soonestScheduledAt([
        { status: 'scheduled', scheduledAt: '2026-03-16 18:00:00.5+00' },
        { status: 'scheduled', scheduledAt: postgres },
      ])
    ).toBe('2026-03-16T15:21:40.957Z');
    expect(
      soonestScheduledAt([
        { status: 'busy', scheduledAt: '2026-03-16 09:00:00+00' },
        { status: 'scheduled', scheduledAt: 'garbage' },
      ])
    ).toBeNull();
    // A serialized absent wake reads the same as an omitted one.
    expect(soonestScheduledAt([{ status: 'scheduled', scheduledAt: null }])).toBeNull();
  });

  it('reports the newest change from a PostgreSQL timestamp as ISO', () => {
    expect(
      newestGlanceableResult([
        { status: 'busy', statusUpdatedAt: '2026-03-16 15:00:00+00' },
        { status: 'retry', statusUpdatedAt: postgres },
      ])
    ).toEqual({ kind: 'needsInput', at: '2026-03-16T15:21:40.957Z' });
  });

  it('reports a date-only wake in the canonical ISO form of its parsed instant', () => {
    // The instant a date-only value denotes is the parser's business (a
    // separate change moves it to local midnight), so this pins the form: the
    // helper reports the parsed instant as ISO 8601, never the raw string.
    expect(soonestScheduledAt([{ status: 'scheduled', scheduledAt: '2026-03-16' }])).toBe(
      parseTimestamp('2026-03-16').toISOString()
    );
  });

  it('carries PostgreSQL timestamps into the snapshot as ISO 8601', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [
        { status: 'permission', statusUpdatedAt: postgres },
        { status: 'scheduled', scheduledAt: '2026-03-16 18:00:00+00' },
      ],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    expect(snapshot.needsInputSince).toBe('2026-03-16T15:21:40.957Z');
    expect(snapshot.scheduledAt).toBe('2026-03-16T18:00:00.000Z');
    expect(snapshot.newestResultKind).toBe('needsInput');
    expect(snapshot.newestResultAt).toBe('2026-03-16T15:21:40.957Z');
    expect(glanceableAgentsSnapshotSchema.safeParse(snapshot).success).toBe(true);
  });
});

describe('shared waiting and front-approval ranking', () => {
  const CLOUD = 'cloud-agent';

  it('selects only attention rows with a session id and prefers a cloud permission', () => {
    const rows = [
      { status: 'retry', statusUpdatedAt: '2026-01-01T00:00:00.000Z' },
      { status: 'busy', statusUpdatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'old-question', status: 'question', statusUpdatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'old-cli', status: 'permission', statusUpdatedAt: '2026-01-02T00:00:00.000Z' },
      {
        id: 'new-cloud',
        status: 'permission',
        statusUpdatedAt: '2026-01-03T00:00:00.000Z',
        connectionId: CLOUD,
      },
    ];
    expect(selectGlanceableWaitingSession(rows)?.id).toBe('new-cloud');
    expect(selectGlanceableWaitingSession([{ status: 'permission' }])).toBeNull();
    expect(selectGlanceableWaitingSession([{ id: 'retry', status: 'retry' }])).toBeNull();
  });

  it('ranks waiting rows by canonical time, then missing/unparseable, then list order', () => {
    const rows = [
      { id: 'invalid', status: 'permission', statusUpdatedAt: '2026-02-30' },
      { id: 'undated', status: 'permission' },
      { id: 'pg', status: 'permission', statusUpdatedAt: '2026-03-16 15:00:00+00' },
      { id: 'later', status: 'permission', statusUpdatedAt: '2026-03-16T16:00:00.000Z' },
      { id: 'tie', status: 'permission', statusUpdatedAt: '2026-03-16 15:00:00+00' },
    ];
    // Same rank: the two tied PostgreSQL rows keep list order; the invalid and
    // missing times sort after every dated row.
    expect(selectGlanceableWaitingSession(rows)?.id).toBe('pg');
    expect(selectGlanceableWaitingSession(rows.filter(row => row.id !== 'pg'))?.id).toBe('tie');
    const untimed = rows.filter(row => row.id === 'invalid' || row.id === 'undated');
    expect(selectGlanceableWaitingSession(untimed)?.id).toBe('invalid');
    expect(selectGlanceableWaitingSession([...untimed].reverse())?.id).toBe('undated');
  });

  it('ranks approval candidates with cloud priority, shared parsing, and stable ties', () => {
    const rows = [
      { id: 'question', status: 'question', statusUpdatedAt: '2026-01-01T00:00:00.000Z' },
      {
        id: 'old-cli',
        status: 'permission',
        statusUpdatedAt: '2026-01-01 00:00:00+00',
        connectionId: 'cli',
      },
      {
        id: 'cloud-invalid',
        status: 'permission',
        statusUpdatedAt: '2026-02-30',
        connectionId: CLOUD,
      },
      {
        id: 'cloud-dated',
        status: 'permission',
        statusUpdatedAt: '2026-01-03T00:00:00.000Z',
        connectionId: CLOUD,
      },
      {
        id: 'cloud-tie',
        status: 'permission',
        statusUpdatedAt: '2026-01-03 00:00:00+00',
        connectionId: CLOUD,
      },
    ];
    expect(pickFrontApprovableSession(rows)?.id).toBe('cloud-dated');
    expect(rankApprovableSessions(rows).map(row => row.id)).toEqual([
      'cloud-dated',
      'cloud-tie',
      'cloud-invalid',
      'old-cli',
    ]);
    const undated = [
      { id: 'undated-1', status: 'permission' },
      { id: 'undated-2', status: 'permission' },
    ];
    expect(pickFrontApprovableSession(undated)?.id).toBe('undated-1');
  });
});

describe('snapshot equality', () => {
  const base = buildGlanceableSnapshot({
    sessions: [{ status: 'busy' }],
    userId: 'u1',
    organizationId: null,
    now: NOW,
    previousRevision: 0,
  });

  it('compares every declared snapshot field', () => {
    expect(sameGlanceableAgentsSnapshot(base, { ...base })).toBe(true);
    expect(sameGlanceableAgentsSnapshot(base, { ...base, revision: base.revision + 1 })).toBe(
      false
    );
    expect(
      sameGlanceableAgentsSnapshot(base, {
        ...base,
        newestResultKind: 'needsInput',
        newestResultAt: '2026-01-01T00:00:00.000Z',
      })
    ).toBe(false);
    expect(
      sameGlanceableAgentsSnapshot(base, { ...base, newestResultAt: '2026-01-01T00:00:00.000Z' })
    ).toBe(false);
  });

  it('ignores only frame fields in content equality', () => {
    expect(
      hasSameGlanceableSnapshotContent(base, {
        ...base,
        revision: base.revision + 1,
        updatedAt: new Date(NOW + 1000).toISOString(),
        expiresAt: new Date(NOW + 1000 + GLANCEABLE_SNAPSHOT_EXPIRY_MS).toISOString(),
        scopeKey: 'other-scope',
        accountEpoch: 2,
        organizationBound: !base.organizationBound,
      })
    ).toBe(true);
    expect(hasSameGlanceableSnapshotContent(base, { ...base, status: 'waiting' })).toBe(false);
    expect(
      hasSameGlanceableSnapshotContent(base, {
        ...base,
        newestResultKind: 'needsInput',
        newestResultAt: '2026-01-01T00:00:00.000Z',
      })
    ).toBe(false);
    expect(
      hasSameGlanceableSnapshotContent(base, {
        ...base,
        newestResultAt: '2026-01-01T00:00:00.000Z',
      })
    ).toBe(false);
  });

  it('treats absent legacy nullable fields as null', () => {
    const {
      scheduledAt: _scheduledAt,
      newestResultKind: _newestResultKind,
      newestResultAt: _newestResultAt,
      ...legacy
    } = base;
    const withNulls = {
      ...base,
      scheduledAt: null,
      newestResultKind: null,
      newestResultAt: null,
    };
    expect(sameGlanceableAgentsSnapshot(legacy as typeof base, withNulls)).toBe(true);
    expect(hasSameGlanceableSnapshotContent(legacy as typeof base, withNulls)).toBe(true);
  });
});
