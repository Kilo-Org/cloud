import {
  buildHomeWidgetData,
  type HomeWidgetData,
  type HomeWidgetSessionRow,
} from '@kilocode/app-shared/home-widget';
import { type GlanceableSnapshotStatusOverride } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetHomeWidgetDataForTests } from '@/lib/glanceable/home-widget-data';
import { copyTranslate } from '@/lib/glanceable/copy.test-helpers';

import { setSurfaceExtras } from '@/lib/glanceable/surface-extras';

import {
  buildAndroidWidgetProps,
  buildCurrentWidgetProps,
  buildGenericWidgetProps,
  redactWidgetPropsForKeyguard,
} from './widget-props';

const NOW = 1_750_000_000_000;
const WAKE = new Date(NOW + 7_200_000).toISOString();
const COPY: Record<string, string> = {
  'glanceable.countNoun.needsInput_one': 'Needs input',
  'glanceable.countNoun.needsInput_other': 'Needs input',
  'glanceable.countNoun.running_one': 'Working',
  'glanceable.countNoun.running_other': 'Working',
  'glanceable.countNoun.scheduled_one': 'Scheduled',
  'glanceable.countNoun.scheduled_other': 'Scheduled',
  'glanceable.countNoun.idle_one': 'Idle',
  'glanceable.countNoun.idle_other': 'Idle',
  'glanceable.count.needsInput_one': '{{displayCount}} Needs input',
  'glanceable.count.needsInput_other': '{{displayCount}} Needs input',
  'glanceable.count.running_one': '{{displayCount}} Working',
  'glanceable.count.running_other': '{{displayCount}} Working',
  'glanceable.count.scheduled_one': '{{displayCount}} Scheduled',
  'glanceable.count.scheduled_other': '{{displayCount}} Scheduled',
  'glanceable.count.idle_one': '{{displayCount}} Idle',
  'glanceable.count.idle_other': '{{displayCount}} Idle',
  'glanceable.waiting': 'Waiting for agents',
  'glanceable.empty': 'No work in progress',
  'glanceable.stale': 'Updates delayed',
  'glanceable.expired': 'Status expired',
  'glanceable.signedOut': 'Sign in to see agents',
  'glanceable.privacy': 'Open Kilo to see agents',
  'glanceable.openAgents': 'Open agents',
  'glanceable.newAgent': 'New agent',
  'common.approve': 'Approve',
  'glanceable.footer.checked': 'Checked {{time}}',
  'glanceable.footer.lastKnown': 'Last known · {{time}}',
  'glanceable.wake.nextRun': 'Next run {{time}}',
  'glanceable.awaitingUpdate': 'Awaiting update',
  'glanceable.wake.wasDue': 'Was due {{time}}',
  'common.agent': 'Agent',
  'glanceable.approving': 'Approving…',
  'glanceable.couldNotApprove': 'Could not approve',
  'agentChat.permissionCard.title': 'Permission required',
  'glanceable.answerNeeded': 'Answer needed',
  'glanceable.waitingToRetry': 'Waiting to retry',
  'glanceable.scheduledWakes': 'wakes {{time}}',
  'common.listJoiner': ', ',
};
const translate = copyTranslate(COPY);
const clock = (at: string) => `clock:${at}`;
function dataFor(sessions: HomeWidgetSessionRow[], status?: GlanceableSnapshotStatusOverride) {
  return buildHomeWidgetData({
    sessions,
    userId: 'user-private-id',
    organizationId: 'org-private-id',
    now: NOW,
    ...(status ? { status } : {}),
  });
}
function propsFor(data: HomeWidgetData) {
  return buildAndroidWidgetProps(data.snapshot, {}, translate, String, clock, data);
}

beforeEach(() => {
  _resetHomeWidgetDataForTests();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
});

const MIXED = dataFor([
  { status: 'permission', title: 'Permission title', approvalKey: 'a'.repeat(64) },
  { status: 'question', title: 'Question title' },
  { status: 'busy', title: 'Running title' },
  { status: 'scheduled', title: 'Schedule title', scheduledAt: WAKE },
  { status: 'idle', title: 'Idle title' },
]);

describe('shared Home presentation localization', () => {
  it('shows the ranked primary and only nonzero supporting counts, with checkedAt', () => {
    const props = propsFor(MIXED);
    expect(props.home).toMatchObject({
      primaryKind: 'needsInput',
      primaryCount: 2,
      canCreate: true,
      canApprove: true,
    });
    expect(props.homeCopy).toMatchObject({
      primaryCount: '2',
      primaryLabel: 'Needs input',
      title: 'Permission title',
      footer: `Checked clock:${MIXED.snapshot.updatedAt}`,
    });
    expect(props.homeCopy.secondaryCounts).toEqual([
      { kind: 'running', count: '1', label: 'Working', text: '1 Working' },
      { kind: 'scheduled', count: '1', label: 'Scheduled', text: '1 Scheduled' },
      { kind: 'idle', count: '1', label: 'Idle', text: '1 Idle' },
    ]);
    expect(propsFor(dataFor([{ status: 'busy' }])).homeCopy.secondaryCounts).toEqual([]);
    const invalid = dataFor([{ status: 'busy' }]);
    invalid.snapshot.updatedAt = 'not-a-timestamp';
    expect(propsFor(invalid).homeCopy.footer).toBeNull();
  });

  it('localizes numbers for the hero, supporting rows and accessibility together', () => {
    const props = buildAndroidWidgetProps(
      MIXED.snapshot,
      {},
      translate,
      value => `digit:${value}`,
      clock,
      MIXED
    );
    expect(props.homeCopy.primaryCount).toBe('digit:2');
    expect(props.homeCopy.secondaryCounts.every(line => line.count === 'digit:1')).toBe(true);
    expect(props.homeCopy.accessibilityLabel).toContain('digit:2 Needs input');
    expect(props.homeCopy.accessibilityLabel).toContain('Checked');
  });

  it('retains counts, action visibility and the confirmed timestamp beyond activity expiry', () => {
    vi.setSystemTime(Date.parse(MIXED.snapshot.expiresAt) + 1);
    const props = buildCurrentWidgetProps(MIXED.snapshot, translate, String, clock, MIXED);
    expect(props.home).toMatchObject({
      primaryCount: 2,
      stale: true,
      checkedAt: MIXED.snapshot.updatedAt,
      canCreate: true,
      canApprove: true,
    });
    expect(props.homeCopy.footer).toBe(`Last known · clock:${MIXED.snapshot.updatedAt}`);
    expect(props.homeCopy.accessibilityLabel).toContain('Last known');
    // Activity expiry still wins for the counts-only props used by notification lifetime.
    expect(props.statusLine).toBe('Status expired');
    expect(props.countLines).toEqual([]);
  });

  it('reads scoped retained Home data rather than the zero-count expired activity snapshot', () => {
    const expired = {
      ...MIXED.snapshot,
      status: 'expired' as const,
      running: 0,
      needsInput: 0,
      scheduled: 0,
      idle: 0,
    };
    const props = buildCurrentWidgetProps(expired, translate, String, clock, MIXED);
    expect(props.home?.primaryCount).toBe(2);
    const noRetained = buildCurrentWidgetProps(expired, translate, String, clock);
    expect(noRetained.home).toMatchObject({ primaryCount: 0, status: 'unavailable' });
  });

  it.each(['signed_out', 'privacy'] as const)(
    'never allows retained titles/counts to override %s',
    status => {
      const props = buildAndroidWidgetProps(
        { ...MIXED.snapshot, status },
        {},
        translate,
        String,
        clock,
        MIXED
      );
      expect(props.home).toMatchObject({
        status,
        primaryCount: 0,
        primaryTitle: null,
        waitingAgents: [],
        scheduledAgents: [],
        canCreate: false,
        canApprove: false,
      });
      expect(props.homeCopy.secondaryCounts).toEqual([]);
      expect(props.homeCopy.footer).toBeNull();
      expect(props.homeCopy.title).toBeNull();
      expect(JSON.stringify(props)).not.toContain('Permission title');
    }
  );

  it.each([{ signedOut: true }, { orgInvalid: true }])(
    'honors a direct auth/scope blank flag %j',
    flags => {
      const props = buildAndroidWidgetProps(MIXED.snapshot, flags, translate, String, clock, MIXED);
      expect(props.home).toMatchObject({ primaryCount: 0, primaryTitle: null });
    }
  );

  it('carries authorized bounded Home titles but no account/session scope identifiers', () => {
    const serialized = JSON.stringify(propsFor(MIXED));
    expect(serialized).toContain('Permission title');
    expect(serialized).not.toContain('user-private-id');
    expect(serialized).not.toContain('org-private-id');
    expect(serialized).not.toContain(MIXED.snapshot.scopeKey);
  });

  it('uses the earliest scheduled wake ahead of idle details and does not invent overdue running', () => {
    const data = dataFor([
      { status: 'scheduled', title: 'Wake', scheduledAt: WAKE },
      { status: 'idle' },
    ]);
    expect(propsFor(data).homeCopy).toMatchObject({
      wake: `Next run clock:${WAKE}`,
      wakePassed: false,
      title: 'Wake',
    });
    vi.setSystemTime(Date.parse(WAKE));
    const props = propsFor(data);
    expect(props.homeCopy).toMatchObject({ wake: 'Awaiting update', wakePassed: true });
    expect(props.home).toMatchObject({ primaryKind: 'scheduled', primaryCount: 1 });
  });

  it('names the clock time a wake was due once its retry window has closed', () => {
    const due = new Date(NOW - 16 * 60_000).toISOString();
    const data = dataFor([{ status: 'scheduled', title: 'Wake', scheduledAt: due }]);
    expect(propsFor(data).homeCopy).toMatchObject({
      wake: `Was due clock:${due}`,
      // A passed wake draws muted on every cell, like the awaiting line.
      wakePassed: true,
    });
    expect(propsFor(data).home).toMatchObject({
      primaryKind: 'scheduled',
      scheduledAt: due,
      awaitingUpdate: false,
    });
  });

  it('keeps unknown wake times absent while retaining the scheduled count', () => {
    const props = propsFor(dataFor([{ status: 'scheduled' }]));
    expect(props.home?.primaryKind).toBe('scheduled');
    expect(props.homeCopy).toMatchObject({ wake: null, title: 'Agent' });
    expect(props.home).toMatchObject({ scheduledAt: null, awaitingUpdate: false });
  });

  it('draws the generic agent label for a backend placeholder title and keeps a named one', () => {
    const placeholder = `New session - ${new Date(NOW).toISOString()}`;
    const unnamed = propsFor(
      dataFor([
        { status: 'permission', title: placeholder },
        { status: 'scheduled', title: placeholder, scheduledAt: WAKE },
      ])
    );
    expect(unnamed.homeCopy.title).toBe('Agent');
    expect(unnamed.homeCopy.waitingAgents.map(row => row.title)).toEqual(['Agent']);
    expect(unnamed.homeCopy.scheduledAgents.map(row => row.title)).toEqual(['Agent']);
    expect(propsFor(MIXED).homeCopy.title).toBe('Permission title');
  });

  it('localizes missing titles generically and carries each waiting reason', () => {
    const data = dataFor([{ status: 'permission' }, { status: 'question' }, { status: 'retry' }]);
    expect(propsFor(data).homeCopy.waitingAgents).toEqual([
      { title: 'Agent', reason: 'Permission required' },
      { title: 'Agent', reason: 'Answer needed' },
      { title: 'Agent', reason: 'Waiting to retry' },
    ]);
  });

  it('carries approve feedback beside the title without claiming that title was approved', () => {
    setSurfaceExtras({ newestSessionTitle: 'not Home data', actionFeedback: 'approving' });
    expect(propsFor(MIXED).homeCopy).toMatchObject({
      actionLine: 'Approving…',
      title: 'Permission title',
    });
    setSurfaceExtras({ newestSessionTitle: 'not Home data', actionFeedback: 'couldNotApprove' });
    expect(propsFor(MIXED).homeCopy.accessibilityLabel).toContain('Could not approve');
    expect(propsFor(dataFor([], 'privacy')).homeCopy.actionLine).toBeNull();
  });

  it('joins both Android spoken labels with the catalog list joiner', () => {
    const ideographic = (key: string): string =>
      key === 'common.listJoiner' ? '、' : translate(key);
    const props = buildAndroidWidgetProps(MIXED.snapshot, {}, ideographic, String, clock, MIXED);
    expect(props.accessibilityLabel).toContain('、');
    expect(props.accessibilityLabel).not.toContain(', ');
    expect(props.homeCopy.accessibilityLabel).toContain('、');
    expect(props.homeCopy.accessibilityLabel).not.toContain(', ');
  });

  it('redacts keyguard titles, approvals and spoken titles while preserving Home counts and actions', () => {
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: 'couldNotApprove' });
    const props = propsFor(MIXED);
    const cachedHome = props.home;
    const cachedCopy = props.homeCopy;
    const redacted = redactWidgetPropsForKeyguard(props);

    expect(redacted).not.toBe(props);
    expect(redacted.home).not.toBe(cachedHome);
    expect(redacted.homeCopy).not.toBe(cachedCopy);
    expect(redacted.home).toMatchObject({
      primaryKind: cachedHome?.primaryKind,
      primaryCount: cachedHome?.primaryCount,
      status: cachedHome?.status,
      checkedAt: cachedHome?.checkedAt,
      scheduledAt: cachedHome?.scheduledAt,
      canCreate: true,
      primaryTitle: null,
      waitingAgents: [],
      scheduledAgents: [],
      approvalKey: null,
      canApprove: false,
    });
    expect(redacted.homeCopy).toMatchObject({
      statusKind: cachedCopy.statusKind,
      primaryKind: cachedCopy.primaryKind,
      primaryCount: cachedCopy.primaryCount,
      primaryLabel: cachedCopy.primaryLabel,
      secondaryCounts: cachedCopy.secondaryCounts,
      footer: cachedCopy.footer,
      wake: cachedCopy.wake,
      title: null,
      waitingAgents: [],
      scheduledAgents: [],
      actionLine: null,
      approveFailed: '',
      accessibilityLabel: redacted.accessibilityLabel,
    });
    expect(redacted.actionFeedback).toBeNull();
    expect(redacted.actions).toEqual({ ...props.actions, approve: false });
    expect(redacted.actions.newAgent).toBe(true);
    expect(redacted.accessibilityLabel).toBe(redacted.homeCopy.accessibilityLabel);
    expect(redacted.homeCopy.accessibilityLabel).toContain('2 Needs input');
    expect(redacted.homeCopy.accessibilityLabel).toContain(
      `Checked clock:${MIXED.snapshot.updatedAt}`
    );
    expect(redacted.homeCopy.accessibilityLabel).not.toContain('Permission title');
    expect(redacted.homeCopy.accessibilityLabel).not.toContain('Could not approve');

    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain('Tap Approve');
    for (const title of [
      'Permission title',
      'Question title',
      'Running title',
      'Schedule title',
      'Idle title',
    ]) {
      expect(serialized).not.toContain(title);
    }

    // The cached Home props stay untouched for Home-screen instances.
    expect(cachedHome?.primaryTitle).toBe('Permission title');
    expect(cachedHome?.waitingAgents.length).toBeGreaterThan(0);
    expect(cachedHome?.canApprove).toBe(true);
    expect(cachedCopy.title).toBe('Permission title');
    expect(cachedCopy.waitingAgents.length).toBeGreaterThan(0);
    expect(cachedCopy.scheduledAgents.length).toBeGreaterThan(0);
    expect(cachedCopy.accessibilityLabel).toContain('Could not approve');
    expect(cachedCopy.accessibilityLabel).not.toBe(redacted.accessibilityLabel);
    expect(cachedCopy.actionLine).toBe('Could not approve');
    expect(props.actionFeedback).toBe('couldNotApprove');
    expect(props.actions.approve).toBe(true);
  });

  it('keeps retained Home counts and footer in the keyguard spoken label past activity expiry', () => {
    vi.setSystemTime(Date.parse(MIXED.snapshot.expiresAt) + 1);
    const props = buildCurrentWidgetProps(MIXED.snapshot, translate, String, clock, MIXED);
    const redacted = redactWidgetPropsForKeyguard(props);

    expect(redacted.homeCopy.accessibilityLabel).toContain('2 Needs input');
    expect(redacted.homeCopy.accessibilityLabel).toContain(
      `Last known · clock:${MIXED.snapshot.updatedAt}`
    );
    expect(redacted.homeCopy.accessibilityLabel).not.toContain('Status expired');
    expect(redacted.homeCopy.accessibilityLabel).not.toContain('Permission title');
    expect(redacted.accessibilityLabel).toBe(redacted.homeCopy.accessibilityLabel);
  });

  it.each([
    ['signed_out', 'Sign in to see agents'],
    ['privacy', 'Open Kilo to see agents'],
  ] as const)('locks the generic no-account %s fallback', (status, statusText) => {
    const props = buildGenericWidgetProps(translate, status);
    expect(props).toMatchObject({
      statusLine: statusText,
      countLines: [],
      actions: { approve: false, newAgent: false },
      home: { status, primaryCount: 0, primaryTitle: null, canCreate: false, canApprove: false },
      homeCopy: {
        statusKind: status,
        status: statusText,
        primaryCount: '0',
        primaryLabel: null,
        title: null,
        footer: null,
        actionLine: null,
        secondaryCounts: [],
        waitingAgents: [],
        scheduledAgents: [],
      },
    });
    expect(props.homeCopy.accessibilityLabel).toContain(statusText);
  });
});
