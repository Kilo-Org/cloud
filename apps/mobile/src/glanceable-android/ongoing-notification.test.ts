import {
  buildGlanceableSnapshot,
  type GlanceableSessionRow,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { describe, expect, it, vi } from 'vitest';

import { copyTranslate } from '@/lib/glanceable/copy.test-helpers';

import {
  buildOngoingNotificationContent,
  type NotificationAction,
  type NotificationFormat,
} from './ongoing-notification';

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
  'glanceable.footer.checked': 'Checked {{time}}',
  'glanceable.footer.lastKnown': 'Last known · {{time}}',
  'glanceable.wake.nextRun': 'Next run {{time}}',
  'glanceable.approving': 'Approving…',
  'glanceable.signedOut': 'Sign in to see agents',
  'glanceable.privacy': 'Open Kilo to see agents',
  'glanceable.expired': 'Status expired',
  'glanceable.waiting': 'Updating agents',
  'glanceable.empty': 'No work in progress',
};
const translate = copyTranslate(COPY);
const FORMAT: NotificationFormat = {
  translate,
  formatCount: String,
  formatClock: at => (at === WAKE ? '6:00 PM' : '4:32 PM'),
};
const IDLE: NotificationAction = { approving: false, failure: null };

function snapshotFor(sessions: GlanceableSessionRow[]) {
  return buildGlanceableSnapshot({
    sessions,
    userId: 'u1',
    organizationId: null,
    now: NOW,
  });
}
const MIXED = snapshotFor([
  { status: 'permission' },
  { status: 'question' },
  { status: 'busy' },
  { status: 'busy' },
  { status: 'busy' },
  { status: 'scheduled', scheduledAt: WAKE },
]);

describe('ongoing notification content (round 8)', () => {
  it('titles the ranked count and lists the others with the checked time', () => {
    expect(buildOngoingNotificationContent(MIXED, FORMAT, IDLE)).toEqual({
      title: '2 Needs input',
      text: '3 Working · 1 Scheduled',
      textIsError: false,
      subText: 'Checked 4:32 PM',
      compactText: '2',
      offersNewAgent: false,
    });
  });

  it('omits the footer and skips the clock formatter when updatedAt is unparseable', () => {
    const working = {
      ...snapshotFor([{ status: 'busy' }]),
      updatedAt: 'not-a-timestamp',
    };
    const formatClock = vi.fn(() => '4:32 PM');
    const content = buildOngoingNotificationContent(working, { ...FORMAT, formatClock }, IDLE);
    expect(content.subText).toBeNull();
    expect(formatClock).not.toHaveBeenCalled();
  });

  it('replaces the text while approving and with the red retry line after a failure', () => {
    expect(
      buildOngoingNotificationContent(MIXED, FORMAT, { approving: true, failure: null })
    ).toMatchObject({
      title: '2 Needs input',
      text: 'Approving…',
      textIsError: false,
    });
    const failure = "Couldn't approve. Tap Approve to try again.";
    expect(
      buildOngoingNotificationContent(MIXED, FORMAT, { approving: false, failure })
    ).toMatchObject({
      text: failure,
      textIsError: true,
    });
  });

  it('offers New agent on a working card, not on a stale one', () => {
    const working = snapshotFor([{ status: 'busy' }, { status: 'busy' }, { status: 'idle' }]);
    expect(buildOngoingNotificationContent(working, FORMAT, IDLE)).toMatchObject({
      title: '2 Working',
      text: '1 Idle',
      offersNewAgent: true,
    });
    expect(
      buildOngoingNotificationContent({ ...working, status: 'stale' }, FORMAT, IDLE)
    ).toMatchObject({ subText: 'Last known · 4:32 PM', offersNewAgent: false });
  });

  it('shows the run time as text and chip when only a wake is scheduled', () => {
    const scheduled = snapshotFor([
      { status: 'scheduled', scheduledAt: WAKE },
      { status: 'scheduled', scheduledAt: new Date(NOW + 9e6).toISOString() },
    ]);
    expect(buildOngoingNotificationContent(scheduled, FORMAT, IDLE)).toMatchObject({
      title: '2 Scheduled',
      text: 'Next run 6:00 PM',
      compactText: '6:00 PM',
    });
  });

  it('keeps a question-only card to its count', () => {
    expect(
      buildOngoingNotificationContent(snapshotFor([{ status: 'question' }]), FORMAT, IDLE)
    ).toMatchObject({ title: '1 Needs input', text: '', compactText: '1' });
  });

  it.each(['signed_out', 'privacy', 'expired', 'waiting', 'empty'] as const)(
    'shows only the status line on %s',
    status => {
      const content = buildOngoingNotificationContent({ ...MIXED, status }, FORMAT, IDLE);
      expect(content).toMatchObject({
        text: '',
        subText: null,
        compactText: null,
        offersNewAgent: false,
      });
      expect(content.title).toBe(
        FORMAT.translate(
          {
            signed_out: 'glanceable.signedOut',
            privacy: 'glanceable.privacy',
            expired: 'glanceable.expired',
            waiting: 'glanceable.waiting',
            empty: 'glanceable.empty',
          }[status]
        )
      );
    }
  );
});
