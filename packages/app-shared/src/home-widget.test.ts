import { describe, expect, it } from 'vitest';
import {
  buildHomeWidgetData,
  buildHomeWidgetDetails,
  buildHomeWidgetPresentation,
  buildHomeWidgetPresentationTimeline,
  buildHomeWidgetRedrawTimeline,
  emptyHomeWidgetDetails,
  homeWidgetPresentationTimelineBoundaries,
  homeWidgetRedrawBoundaries,
  glanceableSessionTitle,
  homeWidgetRefreshAt,
  homeWidgetDataSchema,
  homeWidgetResponseSchema,
} from './home-widget';
import { GLANCEABLE_STALE_MS, GLANCEABLE_TITLE_LIMIT } from './glanceable-agents-snapshot';

const now = Date.parse('2026-10-09T10:00:00.000Z');
const scope = { userId: 'oauth/private-user', organizationId: null, now };

describe('Home-only widget policy', () => {
  it('ranks oldest waits and earliest schedules, bounds lists, and preserves ties', () => {
    const details = buildHomeWidgetDetails([
      { status: 'question', title: 'No known wait' },
      { status: 'permission', title: 'Oldest', statusUpdatedAt: '2026-10-09T08:00:00Z' },
      { status: 'retry', title: 'Stable tie', statusUpdatedAt: '2026-10-09T08:00:00Z' },
      { status: 'permission', title: 'Later', statusUpdatedAt: '2026-10-09T09:00:00Z' },
      { status: 'scheduled', title: 'No wake', scheduledAt: 'invalid' },
      { status: 'scheduled', title: 'First', scheduledAt: '2026-10-09 11:00:00+00' },
      { status: 'scheduled', title: 'Second', scheduledAt: '2026-10-09T12:00:00Z' },
      { status: 'scheduled', title: 'Third', scheduledAt: '2026-10-09T13:00:00Z' },
    ]);
    expect(details.primaryTitle).toBe('Oldest');
    expect(details.waitingAgents.map(row => row.title)).toEqual(['Oldest', 'Stable tie', 'Later']);
    expect(details.scheduledAgents.map(row => row.title)).toEqual(['First', 'Second', 'Third']);
    expect(details.scheduledAgents[0]?.scheduledAt).toBe('2026-10-09T11:00:00.000Z');
  });

  it('ranks a cloud permission ahead of an older non-cloud wait to match the approval front', () => {
    const details = buildHomeWidgetDetails([
      {
        status: 'question',
        title: 'Older question',
        statusUpdatedAt: '2026-10-09T07:00:00Z',
      },
      {
        status: 'permission',
        title: 'Old CLI approval',
        connectionId: 'cli-1',
        statusUpdatedAt: '2026-10-09T08:00:00Z',
      },
      {
        status: 'permission',
        title: 'New cloud approval',
        connectionId: 'cloud-agent',
        statusUpdatedAt: '2026-10-09T09:00:00Z',
      },
    ]);
    expect(details.primaryTitle).toBe('New cloud approval');
    expect(details.waitingAgents.map(row => row.title)).toEqual([
      'New cloud approval',
      'Older question',
      'Old CLI approval',
    ]);
  });

  it('parses PostgreSQL session times for the wait order, scheduled rows, and the wake', () => {
    const details = buildHomeWidgetDetails([
      { status: 'question', title: 'Later', statusUpdatedAt: '2026-10-09 09:30:00.957+00' },
      { status: 'permission', title: 'Oldest', statusUpdatedAt: '2026-10-09 08:00:00+00' },
      { status: 'scheduled', title: 'Wake', scheduledAt: '2026-10-09 09:55:00+00' },
    ]);
    expect(details.primaryTitle).toBe('Oldest');
    expect(details.waitingAgents.map(row => row.title)).toEqual(['Oldest', 'Later']);
    expect(details.scheduledAgents).toEqual([
      { title: 'Wake', scheduledAt: '2026-10-09T09:55:00.000Z' },
    ]);

    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', title: 'Wake', scheduledAt: '2026-10-09 09:55:00+00' }],
    });
    expect(buildHomeWidgetPresentation(data, now)).toMatchObject({
      primaryKind: 'scheduled',
      scheduledAt: '2026-10-09T09:55:00.000Z',
      awaitingUpdate: true,
    });
    // A snapshot restored from an older producer may still carry the raw form.
    data.snapshot.scheduledAt = '2026-10-09 09:55:00+00';
    expect(buildHomeWidgetPresentation(data, now)).toMatchObject({
      scheduledAt: '2026-10-09T09:55:00.000Z',
      awaitingUpdate: true,
    });
    // The wake at 09:55 is past, so the request is its one retry at 10:10.
    expect(homeWidgetRefreshAt(data, now)).toBe(now + 10 * 60 * 1000);
  });

  it('keeps missing titles empty for local fallback and never leaks extra row fields', () => {
    const row = {
      status: 'busy',
      title: `\n${'x'.repeat(GLANCEABLE_TITLE_LIMIT + 1)}`,
      id: 'private-session',
      prompt: 'private-prompt',
      repository: 'private-repository',
    };
    const data = buildHomeWidgetData({ ...scope, sessions: [row] });
    expect(homeWidgetDataSchema.safeParse(data).success).toBe(true);
    expect(data.details.primaryTitle).toHaveLength(GLANCEABLE_TITLE_LIMIT);
    expect(JSON.stringify(data.snapshot)).not.toContain('xxx');
    for (const forbidden of [row.id, row.prompt, row.repository, scope.userId]) {
      expect(JSON.stringify(data)).not.toContain(forbidden);
    }
    expect(buildHomeWidgetDetails([{ status: 'permission' }]).waitingAgents[0]?.title).toBe('');
  });

  it('names a session through the shared rule and keeps a title that extends the placeholder', () => {
    const placeholder = 'New session - 2026-09-22T01:09:45.623Z';
    expect(glanceableSessionTitle(placeholder)).toBeNull();
    expect(glanceableSessionTitle(' \n ')).toBeNull();
    expect(glanceableSessionTitle('Named')).toBe('Named');
    expect(glanceableSessionTitle(`${placeholder} follow-up`)).toBe(`${placeholder} follow-up`);
    expect(glanceableSessionTitle('a'.repeat(GLANCEABLE_TITLE_LIMIT + 5))).toHaveLength(
      GLANCEABLE_TITLE_LIMIT
    );
    // The stored details keep the plain cut, so every app build reads a payload.
    expect(
      buildHomeWidgetDetails([{ status: 'permission', title: placeholder }]).waitingAgents[0]?.title
    ).toBe(placeholder);
  });

  it('carries only printed characters in a title', () => {
    const primary = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'permission', title: 'Review \u202econfig files' }],
    });
    expect(primary.details.primaryTitle).toBe('Review config files');
    expect(homeWidgetDataSchema.safeParse(primary).success).toBe(true);
    const scheduled = buildHomeWidgetData({
      ...scope,
      sessions: [
        {
          status: 'scheduled',
          title: '\u2066Deploy\u2069 \u200bnow\u2060',
          scheduledAt: '2026-10-09T11:00:00Z',
        },
      ],
    });
    expect(scheduled.details.scheduledAgents[0]?.title).toBe('Deploy now');
  });

  it('drops every non-printing code point and keeps joining characters', () => {
    const dropped = [
      0x061c, 0x200b, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2061,
      0x2062, 0x2063, 0x2064, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff,
    ];
    const title = `${dropped.map(code => `a${String.fromCodePoint(code)}`).join('')}z`;
    const details = buildHomeWidgetDetails([{ status: 'permission', title }]);
    expect(details.waitingAgents[0]?.title).toBe(`${'a'.repeat(dropped.length)}z`);
    const joined = 'می\u200cخواهم 👨\u200d👩\u200d👧';
    expect(
      buildHomeWidgetDetails([{ status: 'permission', title: joined }]).waitingAgents[0]?.title
    ).toBe(joined);
  });

  it('keeps widget titles on one line', () => {
    const details = buildHomeWidgetDetails([
      { status: 'permission', title: 'Build\u2028\u2029 assets\u0000 now' },
    ]);
    expect(details.waitingAgents[0]?.title).toBe('Build   assets  now');
  });

  it('keeps the details payload printable across every row', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [
        {
          status: 'permission',
          title: '\u202eApprove\u2066 the\u2069 \u200bplan',
          statusUpdatedAt: '2026-10-09T09:00:00Z',
        },
        {
          status: 'scheduled',
          title: '\ufeffNightly\u2060 run',
          scheduledAt: '2026-10-09T11:00:00Z',
        },
        { status: 'busy', title: '\u200bBuild' },
      ],
    });
    expect(data.details.primaryTitle).toBe('Approve the plan');
    expect(data.details.scheduledAgents[0]?.title).toBe('Nightly run');
    expect(JSON.stringify(data.details)).toMatch(/^[\x20-\x7e]*$/);
  });

  it('bounds the title by printed characters', () => {
    const details = buildHomeWidgetDetails([
      {
        status: 'permission',
        title: `${'\u200b'.repeat(400)}${'y'.repeat(GLANCEABLE_TITLE_LIMIT + 10)}`,
      },
    ]);
    expect(details.waitingAgents[0]?.title).toHaveLength(GLANCEABLE_TITLE_LIMIT);
  });

  it('preserves complete emoji at the title limit', () => {
    for (const padding of [GLANCEABLE_TITLE_LIMIT - 2, GLANCEABLE_TITLE_LIMIT - 1]) {
      const prefix = 'a'.repeat(padding);
      const details = buildHomeWidgetDetails([
        { status: 'permission', title: `\u200b${prefix}🚀next` },
      ]);
      expect(details.primaryTitle).toBe(
        padding === GLANCEABLE_TITLE_LIMIT - 2 ? `${prefix}🚀` : prefix
      );
      expect(details.waitingAgents[0]?.title).toBe(details.primaryTitle);
    }
  });

  it('preserves a joined emoji at the title limit', () => {
    const family = '👨‍👩‍👧';
    const fits = 'a'.repeat(GLANCEABLE_TITLE_LIMIT - 8);
    const overflows = 'a'.repeat(GLANCEABLE_TITLE_LIMIT - 7);
    const fitting = buildHomeWidgetDetails([
      { status: 'permission', title: `${fits}${family}next` },
    ]);
    expect(fitting.primaryTitle).toBe(`${fits}${family}`);
    const overflowing = buildHomeWidgetDetails([
      { status: 'permission', title: `${overflows}${family}next` },
    ]);
    expect(overflowing.primaryTitle).toBe(overflows);
    expect(overflowing.waitingAgents[0]?.title).toBe(overflows);
  });

  it('uses one priority and excludes every zero-count secondary row', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [
        { status: 'scheduled', title: 'Soon', scheduledAt: '2026-10-09T11:00:00Z' },
        { status: 'idle', title: 'Quiet' },
      ],
    });
    const home = buildHomeWidgetPresentation(data, now);
    expect(home.primaryKind).toBe('scheduled');
    expect(home.primaryTitle).toBe('Soon');
    expect(home.secondaryCounts).toEqual([{ kind: 'idle', count: 1 }]);
    expect(home.scheduledAt).toBe('2026-10-09T11:00:00.000Z');
    const running = buildHomeWidgetData({
      ...scope,
      sessions: [
        { status: 'busy', title: 'Running' },
        { status: 'scheduled', title: 'Soon' },
      ],
    });
    expect(buildHomeWidgetPresentation(running, now).primaryKind).toBe('running');
    const waiting = buildHomeWidgetData({
      ...scope,
      sessions: [
        { status: 'busy', title: 'Running' },
        { status: 'question', title: 'Older question', statusUpdatedAt: '2026-10-09T09:00:00Z' },
        {
          status: 'permission',
          title: 'Approve',
          statusUpdatedAt: '2026-10-09T09:30:00Z',
          approvalKey: 'a'.repeat(64),
        },
      ],
    });
    expect(buildHomeWidgetPresentation(waiting, now)).toMatchObject({
      primaryKind: 'needsInput',
      primaryTitle: 'Approve',
      canApprove: true,
      approvalKey: 'a'.repeat(64),
    });
    const unknownRequest = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'permission', title: 'Approve' }],
    });
    expect(buildHomeWidgetPresentation(unknownRequest, now)).toMatchObject({
      canApprove: false,
      approvalKey: null,
    });
    expect(buildHomeWidgetDetails([{ status: 'permission', title: 'Approve' }]).primaryKind).toBe(
      'needsInput'
    );
    expect(buildHomeWidgetDetails([{ status: 'busy', title: 'Running' }]).primaryKind).toBe(
      'running'
    );
    expect(
      buildHomeWidgetDetails([
        { status: 'scheduled', title: 'Soon', scheduledAt: '2026-10-09T11:00:00Z' },
      ]).primaryKind
    ).toBe('scheduled');
    expect(buildHomeWidgetDetails([{ status: 'idle', title: 'Quiet' }]).primaryKind).toBe('idle');
    expect(buildHomeWidgetDetails([]).primaryKind).toBeNull();
  });

  it('drops an approval key the schema rejects, keeping a valid key and null unchanged', () => {
    const malformed = ['', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(65)];
    for (const approvalKey of malformed) {
      const data = buildHomeWidgetData({
        ...scope,
        sessions: [{ status: 'permission', title: 'Approve', approvalKey }],
      });
      expect(data.details.approvalKey).toBeNull();
      expect(homeWidgetDataSchema.safeParse(data).success).toBe(true);
      expect(buildHomeWidgetPresentation(data, now)).toMatchObject({
        canApprove: false,
        approvalKey: null,
      });
    }
    const valid = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'permission', title: 'Approve', approvalKey: 'a'.repeat(64) }],
    });
    expect(valid.details.approvalKey).toBe('a'.repeat(64));
  });

  it('derives the approval key and Approve from one availability rule when the counts differ', () => {
    const approvalKey = 'a'.repeat(64);
    // A permission row sets both counts, so a schema-valid payload whose counts
    // diverge moves one count on the snapshot the builder produced.
    const approvable = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'permission', title: 'Approve', approvalKey }],
    });
    const approvableWithoutWait = {
      ...approvable,
      snapshot: { ...approvable.snapshot, needsInput: 0 },
    };
    expect(homeWidgetDataSchema.safeParse(approvableWithoutWait).success).toBe(true);
    expect(buildHomeWidgetPresentation(approvableWithoutWait, now)).toMatchObject({
      canApprove: true,
      approvalKey,
    });
    // No consumer reads `home.approvalKey` without `canApprove`, so a key no
    // Approve can submit must not leave this policy at all.
    const waitWithoutApproval = {
      ...approvable,
      snapshot: { ...approvable.snapshot, needsApproval: 0 },
    };
    expect(homeWidgetDataSchema.safeParse(waitWithoutApproval).success).toBe(true);
    expect(buildHomeWidgetPresentation(waitWithoutApproval, now)).toMatchObject({
      canApprove: false,
      approvalKey: null,
    });
    // An approvable count with no valid key offers no Approve and carries no key.
    const approvalWithoutKey = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'permission', title: 'Approve' }],
    });
    const approvalWithoutKeyOrWait = {
      ...approvalWithoutKey,
      snapshot: { ...approvalWithoutKey.snapshot, needsInput: 0 },
    };
    expect(homeWidgetDataSchema.safeParse(approvalWithoutKeyOrWait).success).toBe(true);
    expect(buildHomeWidgetPresentation(approvalWithoutKeyOrWait, now)).toMatchObject({
      canApprove: false,
      approvalKey: null,
    });
  });

  it('withholds Approve and its key from a terminal snapshot that still carries an approvable permission row', () => {
    const approvalKey = 'a'.repeat(64);
    // A built terminal payload has empty details, so the gate is only reachable by
    // forcing the status on a payload whose counts and key survived.
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'permission', title: 'Approve', approvalKey }],
    });
    expect(data.snapshot.needsApproval).toBe(1);
    expect(data.snapshot.needsInput).toBe(1);
    expect(data.details.approvalKey).toBe(approvalKey);
    expect(buildHomeWidgetPresentation(data, now)).toMatchObject({
      canApprove: true,
      approvalKey,
    });
    for (const status of ['signed_out', 'privacy'] as const) {
      data.snapshot.status = status;
      expect(buildHomeWidgetPresentation(data, now)).toMatchObject({
        status,
        canApprove: false,
        approvalKey: null,
      });
      // The details survive; only the presentation gate drops them.
      expect(data.details.approvalKey).toBe(approvalKey);
    }
  });

  it('offers Approve only from a permission row and keeps the count key-independent', () => {
    const questionKey = 'a'.repeat(64);
    // Both rows need input, only the permission row can be approved. The
    // question row carries the only key, so it ranks first and owns the title.
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [
        { status: 'question', title: 'Pick a branch', approvalKey: questionKey },
        { status: 'permission', title: 'Approve deploy' },
      ],
    });
    expect(data.snapshot.needsApproval).toBe(1);
    expect(data.snapshot.needsInput).toBe(2);
    expect(data.details.approvalKey).toBeNull();
    const home = buildHomeWidgetPresentation(data, now);
    expect(home.approvalKey).toBeNull();
    expect(home.canApprove).toBe(false);
    expect(home.waitingAgents).toEqual([
      { title: 'Pick a branch', kind: 'question' },
      { title: 'Approve deploy', kind: 'permission' },
    ]);
    expect(data.details.primaryTitle).toBe('Pick a branch');

    // With a key on both rows the rank still answers only "carries a key", so
    // the older question row leads while Approve takes the permission key.
    const permissionKey = 'b'.repeat(64);
    const bothKeyed = buildHomeWidgetData({
      ...scope,
      sessions: [
        {
          status: 'question',
          title: 'Pick a branch',
          approvalKey: questionKey,
          statusUpdatedAt: '2026-10-09T09:00:00Z',
        },
        {
          status: 'permission',
          title: 'Approve deploy',
          approvalKey: permissionKey,
          statusUpdatedAt: '2026-10-09T09:30:00Z',
        },
      ],
    });
    expect(bothKeyed.details.approvalKey).toBe(permissionKey);
    const bothKeyedHome = buildHomeWidgetPresentation(bothKeyed, now);
    expect(bothKeyedHome.approvalKey).toBe(permissionKey);
    expect(bothKeyedHome.canApprove).toBe(true);
    expect(bothKeyedHome.waitingAgents).toEqual([
      { title: 'Pick a branch', kind: 'question' },
      { title: 'Approve deploy', kind: 'permission' },
    ]);
    expect(bothKeyed.details.primaryTitle).toBe('Pick a branch');
  });

  it('hides a title whose kind no longer matches the presented kind', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'busy', title: 'Running' }],
    });
    data.details = { ...data.details, primaryKind: 'needsInput', primaryTitle: 'Old wait' };
    expect(buildHomeWidgetPresentation(data, now)).toMatchObject({
      primaryKind: 'running',
      primaryCount: 1,
      primaryTitle: null,
    });
  });

  it('keeps the title of a stored payload that carries no kind', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'permission', title: 'Approve', approvalKey: 'a'.repeat(64) }],
    });
    const olderDetails: Record<string, unknown> = { ...data.details };
    delete olderDetails.primaryKind;
    const parsed = homeWidgetDataSchema.parse({ snapshot: data.snapshot, details: olderDetails });
    expect(parsed.details.primaryKind).toBeUndefined();
    expect(parsed.details.primaryTitle).toBe('Approve');
    expect(buildHomeWidgetPresentation(parsed, now).primaryTitle).toBe('Approve');
    // A payload that carries an explicit null kind is the same unknown kind.
    const nullKind = homeWidgetDataSchema.parse({
      snapshot: data.snapshot,
      details: { ...data.details, primaryKind: null },
    });
    expect(buildHomeWidgetPresentation(nullKind, now).primaryTitle).toBe('Approve');
  });

  it('retains expired counts and honest checkedAt without inventing activity at a missed wake', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', title: 'Wake', scheduledAt: '2026-10-09T10:15:00Z' }],
    });
    expect(buildHomeWidgetPresentation(data, now).stale).toBe(false);
    expect(buildHomeWidgetPresentation(data, now + GLANCEABLE_STALE_MS).stale).toBe(true);
    data.snapshot.status = 'expired';
    const later = now + 10 * 60 * 60 * 1000;
    expect(buildHomeWidgetPresentation(data, later)).toMatchObject({
      status: 'content',
      primaryKind: 'scheduled',
      primaryCount: 1,
      checkedAt: new Date(now).toISOString(),
      stale: true,
      // The 10:15 wake and its 10:30 retry are long past, so no update is promised.
      awaitingUpdate: false,
      canCreate: true,
    });
    expect(homeWidgetRefreshAt(data, later)).toBe(later + 30 * 60 * 1000);
    const missing = buildHomeWidgetData({ ...scope, sessions: [{ status: 'scheduled' }] });
    expect(buildHomeWidgetPresentation(missing, later)).toMatchObject({
      primaryKind: 'scheduled',
      scheduledAt: null,
      awaitingUpdate: false,
    });
  });

  it('hides retained private work on explicit auth/privacy terminals and never manufactures work', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'permission', title: 'Private' }],
    });
    for (const status of ['signed_out', 'privacy'] as const) {
      data.snapshot.status = status;
      expect(buildHomeWidgetPresentation(data, now)).toMatchObject({
        status,
        primaryKind: null,
        primaryCount: 0,
        secondaryCounts: [],
        primaryTitle: null,
        waitingAgents: [],
        scheduledAgents: [],
        canCreate: false,
        canApprove: false,
      });
    }
    const expiredWithoutConfirmation = buildHomeWidgetData({
      ...scope,
      sessions: [],
      status: 'expired',
    });
    expect(buildHomeWidgetPresentation(expiredWithoutConfirmation, now)).toMatchObject({
      status: 'unavailable',
      primaryKind: null,
      primaryCount: 0,
      checkedAt: null,
    });
  });

  it('keeps each terminal payload empty lists its own, so one scope cannot fill another', () => {
    const first = buildHomeWidgetData({ ...scope, sessions: [], status: 'privacy' });
    const second = buildHomeWidgetData({ ...scope, sessions: [], status: 'privacy' });
    first.details.waitingAgents.push({ title: 'Private', kind: 'permission' });
    expect(second.details.waitingAgents).toEqual([]);
    expect(emptyHomeWidgetDetails().waitingAgents).toEqual([]);
  });

  it('requests active/quiet cadence and an earlier future wake without tight overdue polling', () => {
    const active = buildHomeWidgetData({ ...scope, sessions: [{ status: 'busy' }] });
    const idle = buildHomeWidgetData({ ...scope, sessions: [{ status: 'idle' }] });
    const empty = buildHomeWidgetData({ ...scope, sessions: [] });
    const scheduled = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', scheduledAt: '2026-10-09T10:05:00Z' }],
    });
    expect(homeWidgetRefreshAt(active, now)).toBe(now + 30 * 60 * 1000);
    expect(homeWidgetRefreshAt(idle, now)).toBe(now + 2 * 60 * 60 * 1000);
    expect(homeWidgetRefreshAt(empty, now)).toBe(now + 2 * 60 * 60 * 1000);
    expect(homeWidgetRefreshAt(scheduled, now)).toBe(now + 5 * 60 * 1000);
    // At the wake instant the 15-minute retry is the earliest request.
    expect(homeWidgetRefreshAt(scheduled, now + 5 * 60 * 1000)).toBe(now + 20 * 60 * 1000);
  });

  it('retries a passed wake once and then backs off to the active interval', () => {
    const future = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', scheduledAt: '2026-10-09T10:05:00Z' }],
    });
    const wake = now + 5 * 60 * 1000;
    // Before the wake: the wake itself is the request and no update is promised.
    expect(homeWidgetRefreshAt(future, now)).toBe(wake);
    expect(buildHomeWidgetPresentation(future, now).awaitingUpdate).toBe(false);
    expect(buildHomeWidgetPresentationTimeline(future, now).map(entry => entry.at)).toContain(wake);

    const passed = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', scheduledAt: '2026-10-09T09:59:00Z' }],
    });
    const retry = now + 14 * 60 * 1000;
    // One minute after the wake, the one retry at wake + 15 minutes is the request.
    expect(homeWidgetRefreshAt(passed, now)).toBe(retry);
    expect(buildHomeWidgetPresentation(passed, now).awaitingUpdate).toBe(true);
    // The retry deadline is still a native boundary while the wake itself is past.
    expect(buildHomeWidgetPresentationTimeline(passed, now).map(entry => entry.at)).toEqual([
      now,
      retry,
      now + 30 * 60 * 1000,
    ]);
    // At the retry deadline the card stops promising an update and backs off.
    expect(buildHomeWidgetPresentation(passed, retry).awaitingUpdate).toBe(false);
    expect(homeWidgetRefreshAt(passed, retry)).toBe(retry + 30 * 60 * 1000);
    // Forty minutes past the wake is ordinary active cadence.
    const late = now + 39 * 60 * 1000;
    expect(buildHomeWidgetPresentation(passed, late).awaitingUpdate).toBe(false);
    expect(homeWidgetRefreshAt(passed, late)).toBe(late + 30 * 60 * 1000);

    const terminal = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', scheduledAt: '2026-10-09T09:59:00Z' }],
    });
    terminal.snapshot.status = 'signed_out';
    expect(buildHomeWidgetPresentationTimeline(terminal, now).map(entry => entry.at)).toEqual([
      now,
    ]);
    expect(homeWidgetRefreshAt(terminal, now)).toBe(now + 2 * 60 * 60 * 1000);
  });

  it('refreshes uncertain empty snapshots on the active cadence', () => {
    for (const status of ['waiting', 'stale', 'expired'] as const) {
      const data = buildHomeWidgetData({ ...scope, sessions: [], status });
      expect(homeWidgetRefreshAt(data, now)).toBe(now + 30 * 60 * 1000);
    }
  });

  it('keeps a terminal snapshot quiet and unstale even when its counts survive', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'permission', title: 'Private' }],
    });
    data.snapshot.status = 'signed_out';
    expect(homeWidgetRefreshAt(data, now)).toBe(now + 2 * 60 * 60 * 1000);
    expect(buildHomeWidgetPresentation(data, now).stale).toBe(false);
    expect(buildHomeWidgetPresentationTimeline(data, now).map(entry => entry.at)).toEqual([now]);
  });
});

describe('native Home presentation timeline', () => {
  it('sorts and deduplicates stale/wake boundaries and uses the same presentation policy', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [
        {
          status: 'scheduled',
          scheduledAt: '2026-10-09T10:05:00Z',
        },
      ],
    });
    const timeline = buildHomeWidgetPresentationTimeline(data, now);
    expect(timeline.map(entry => entry.at)).toEqual([
      now,
      now + 5 * 60 * 1000,
      now + 20 * 60 * 1000,
      now + GLANCEABLE_STALE_MS,
    ]);
    expect(timeline[1]?.home.awaitingUpdate).toBe(true);
    // The retry deadline ends the promised update.
    expect(timeline[2]?.home.awaitingUpdate).toBe(false);
    expect(timeline[3]?.home.stale).toBe(true);
    for (const entry of timeline) {
      expect(entry.home).toEqual(buildHomeWidgetPresentation(data, entry.at));
    }
    data.snapshot.scheduledAt = new Date(now + GLANCEABLE_STALE_MS).toISOString();
    expect(buildHomeWidgetPresentationTimeline(data, now)).toHaveLength(3);
    expect(buildHomeWidgetPresentationTimeline(data, now + GLANCEABLE_STALE_MS)).toHaveLength(2);
    data.snapshot.status = 'privacy';
    expect(buildHomeWidgetPresentationTimeline(data, now)).toHaveLength(1);
  });

  it('computes the timeline boundaries independently of presentation building', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', scheduledAt: '2026-10-09T10:05:00Z' }],
    });
    const wake = now + 5 * 60 * 1000;
    const boundaries = homeWidgetPresentationTimelineBoundaries(data, now);
    expect(boundaries).toEqual([now, wake, wake + 15 * 60 * 1000, now + GLANCEABLE_STALE_MS]);
    expect(boundaries).toEqual(
      buildHomeWidgetPresentationTimeline(data, now).map(entry => entry.at)
    );
  });

  it('preserves the existing timeline entries for a non-finite now', () => {
    const data = buildHomeWidgetData({ ...scope, sessions: [] });
    const timeline = buildHomeWidgetPresentationTimeline(data, Number.NaN);
    expect(timeline).toHaveLength(1);
    expect(Number.isNaN(timeline[0]?.at)).toBe(true);
    expect(timeline[0]?.home).toEqual(buildHomeWidgetPresentation(data, Number.NaN));
    expect(homeWidgetPresentationTimelineBoundaries(data, Number.NaN)).toHaveLength(1);
  });

  it('publishes one wake and its strictly later retry, never a duplicate instant', () => {
    // The retry is the wake plus the scheduler floor, so it cannot equal the
    // wake. Publish both and assert the ordering the timeline relies on
    // instead of a dedupe comparison that could never be false.
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', scheduledAt: '2026-10-09T10:05:00Z' }],
    });
    const wake = now + 5 * 60 * 1000;
    expect(buildHomeWidgetPresentationTimeline(data, now).map(entry => entry.at)).toEqual([
      now,
      wake,
      wake + 15 * 60 * 1000,
      now + GLANCEABLE_STALE_MS,
    ]);
  });

  it('drops the retry when it lands on the stale instant', () => {
    // A wake fifteen minutes after the snapshot write puts the retry on the
    // stale deadline exactly (active cadence is thirty minutes), so the two
    // boundaries coincide and the timeline publishes the instant once.
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [
        { status: 'scheduled', scheduledAt: new Date(now + 15 * 60 * 1000).toISOString() },
      ],
    });
    const wake = now + 15 * 60 * 1000;
    expect(buildHomeWidgetPresentationTimeline(data, now).map(entry => entry.at)).toEqual([
      now,
      wake,
      now + GLANCEABLE_STALE_MS,
    ]);
  });

  it('keeps every built timeline inside the response schema the client parses', () => {
    // The published timeline is capped, and a cap below the longest policy
    // output would make the app silently drop a whole response.
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', scheduledAt: '2026-10-09T10:05:00Z' }],
    });
    const timeline = buildHomeWidgetPresentationTimeline(data, now);
    expect(timeline).toHaveLength(4);
    expect(
      homeWidgetResponseSchema.safeParse({
        ...data,
        home: buildHomeWidgetPresentation(data, now),
        refreshAt: homeWidgetRefreshAt(data, now),
        presentationTimeline: timeline,
      }).success
    ).toBe(true);
  });

  it('computes one shared offline redraw boundary list with scheduled agents and local midnight', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', title: 'Wake', scheduledAt: '2026-10-09T11:00:00Z' }],
    });
    data.details.scheduledAgents = [
      { title: 'No wake', scheduledAt: 'invalid' },
      { title: 'Later', scheduledAt: '2026-10-09T12:30:00Z' },
    ];
    const date = new Date(now);
    const midnight = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
    const boundaries = homeWidgetRedrawBoundaries(data.snapshot, data, now);
    const expected = [
      ...new Set([
        now + 30 * 60 * 1000,
        Date.parse('2026-10-09T11:00:00Z'),
        Date.parse('2026-10-09T11:15:00Z'),
        Date.parse('2026-10-09T12:30:00Z'),
        midnight,
        Date.parse(data.snapshot.expiresAt),
      ]),
    ].sort((a, b) => a - b);
    expect(boundaries).toEqual(expected);
    expect(new Set(boundaries).size).toBe(boundaries.length);
    expect(boundaries.every(at => Number.isFinite(at) && at > now)).toBe(true);
  });

  it('builds the native redraw timeline with scheduled agent wakes, expiry, and device-local midnight', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [{ status: 'scheduled', title: 'Wake', scheduledAt: '2026-10-09T11:00:00Z' }],
    });
    data.details.scheduledAgents = [
      { title: 'No wake', scheduledAt: 'invalid' },
      { title: 'Later', scheduledAt: '2026-10-09T12:30:00Z' },
    ];
    const timeline = buildHomeWidgetRedrawTimeline(data, now, 'UTC');
    const times = timeline.map(entry => entry.at);
    expect(times[0]).toBe(now);
    expect(times).toContain(Date.parse('2026-10-09T11:00:00Z'));
    expect(times).toContain(Date.parse('2026-10-09T12:30:00Z'));
    expect(times).toContain(Date.parse(data.snapshot.expiresAt));
    expect(times).toContain(Date.parse('2026-10-10T00:00:00Z'));
    expect(new Set(times).size).toBe(times.length);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    for (const entry of timeline) {
      expect(entry.home).toEqual(buildHomeWidgetPresentation(data, entry.at));
    }
    expect(
      homeWidgetResponseSchema.safeParse({
        ...data,
        home: buildHomeWidgetPresentation(data, now),
        refreshAt: homeWidgetRefreshAt(data, now),
        redrawTimeline: timeline,
      }).success
    ).toBe(true);
  });

  it('resolves the next local midnight in the device timezone supplied by the caller', () => {
    const data = buildHomeWidgetData({ ...scope, sessions: [] });
    const timesIn = (timeZone: string) =>
      buildHomeWidgetRedrawTimeline(data, now, timeZone).map(entry => entry.at);
    expect(timesIn('UTC')).toContain(Date.parse('2026-10-10T00:00:00Z'));
    expect(timesIn('America/Los_Angeles')).toContain(Date.parse('2026-10-10T07:00:00Z'));
    expect(timesIn('Asia/Tokyo')).toContain(Date.parse('2026-10-09T15:00:00Z'));
  });

  it('flips the stale flag exactly at the boundary the timeline publishes', () => {
    const data = buildHomeWidgetData({
      ...scope,
      sessions: [
        { status: 'permission', title: 'Approve', statusUpdatedAt: '2026-10-09T09:55:00Z' },
      ],
    });
    const deadline = now + 30 * 60 * 1000;
    const timeline = buildHomeWidgetPresentationTimeline(data, now);
    expect(timeline.map(entry => entry.at)).toEqual([now, deadline]);
    expect(buildHomeWidgetPresentation(data, deadline - 1).stale).toBe(false);
    expect(buildHomeWidgetPresentation(data, deadline).stale).toBe(true);
    expect(timeline[1]?.home.stale).toBe(true);
    expect(timeline[1]?.home).toEqual(buildHomeWidgetPresentation(data, deadline));
  });
});
