/* eslint-disable max-lines -- one suite covers snapshot aging, presentation precedence, counts and spoken labels together */
import { describe, expect, it, vi } from 'vitest';

import {
  buildGlanceableSnapshot,
  GLANCEABLE_STALE_MS,
  type GlanceableAgentsSnapshot,
  type GlanceableSnapshotStatusOverride,
} from '@kilocode/app-shared/glanceable-agents-snapshot';

import {
  ageGlanceableSnapshot,
  glanceableCountLines,
  glanceableFooterLine,
  glanceableScheduledAt,
  glanceableSpokenLabel,
  glanceableStatusCopyKey,
  primaryGlanceableCount,
  resolveGlanceableStatus,
} from './presentation';

const NOW = 1_750_000_000_000;

function snapshot(overrides: {
  sessions?: { status: string; scheduledAt?: string }[];
  status?: GlanceableSnapshotStatusOverride;
}): GlanceableAgentsSnapshot {
  return buildGlanceableSnapshot({
    sessions: overrides.sessions ?? [],
    userId: 'u1',
    organizationId: null,
    now: NOW,
    ...(overrides.status === undefined ? {} : { status: overrides.status }),
  });
}

describe('snapshot aging', () => {
  it('expires happy snapshots at their expiry with zeroed counts and timestamps', () => {
    const fresh = snapshot({
      sessions: [
        { status: 'busy' },
        { status: 'permission' },
        { status: 'scheduled', scheduledAt: '2026-09-24T09:00:00.000Z' },
      ],
    });
    expect(ageGlanceableSnapshot(fresh, NOW)).toBe(fresh);
    const expired = ageGlanceableSnapshot(fresh, Date.parse(fresh.expiresAt));
    expect(expired).toMatchObject({
      status: 'expired',
      running: 0,
      needsInput: 0,
      needsApproval: 0,
      idle: 0,
      scheduled: 0,
      needsInputSince: null,
      scheduledAt: null,
    });
  });

  it.each(['happy', 'stale'] as const)('treats an unusable expiresAt on %s as expired', status => {
    const fresh = snapshot({
      sessions: [{ status: 'busy' }],
      ...(status === 'stale' ? { status } : {}),
    });
    const expired = ageGlanceableSnapshot({ ...fresh, expiresAt: 'not-a-timestamp' }, NOW);
    expect(expired).toMatchObject({ status: 'expired', running: 0, needsInput: 0 });
  });

  it('marks a happy snapshot stale after the stale window while keeping its counts', () => {
    const fresh = snapshot({ sessions: [{ status: 'busy' }] });
    const staleAt = Date.parse(fresh.updatedAt) + GLANCEABLE_STALE_MS;
    expect(ageGlanceableSnapshot(fresh, staleAt)).toMatchObject({ status: 'stale', running: 1 });
    const stale = snapshot({ sessions: [{ status: 'busy' }], status: 'stale' });
    expect(ageGlanceableSnapshot(stale, staleAt)).toBe(stale);
  });

  it.each(['waiting', 'empty', 'signed_out', 'privacy'] as const)(
    'preserves a %s snapshot unchanged',
    status => {
      const locked = {
        ...snapshot({ sessions: [{ status: 'busy' }] }),
        status,
        expiresAt: 'not-a-timestamp',
      };
      expect(ageGlanceableSnapshot(locked, NOW)).toBe(locked);
    }
  );
});

describe('checked-time footer', () => {
  const translate = (key: string, options?: Record<string, unknown>) =>
    typeof options?.time === 'string' ? `${key}:${options.time}` : key;

  it('omits the footer and skips the clock formatter for missing or unparseable timestamps', () => {
    const formatClock = vi.fn(() => '4:32 PM');
    expect(glanceableFooterLine(null, false, translate, formatClock)).toBeNull();
    expect(glanceableFooterLine('not-a-timestamp', false, translate, formatClock)).toBeNull();
    expect(formatClock).not.toHaveBeenCalled();
  });

  it('formats checked and last-known footers with the injected formatter', () => {
    const stamp = '2025-06-15T10:00:00.000Z';
    expect(glanceableFooterLine(stamp, false, translate, () => '4:32 PM')).toBe(
      'glanceable.footer.checked:4:32 PM'
    );
    expect(glanceableFooterLine(stamp, true, translate, () => '4:32 PM')).toBe(
      'glanceable.footer.lastKnown:4:32 PM'
    );
  });
});

describe('presentation precedence', () => {
  it('signed-out flag wins over org-invalid and the snapshot status', () => {
    expect(
      resolveGlanceableStatus(snapshot({ sessions: [{ status: 'busy' }] }), { signedOut: true })
    ).toBe('signed_out');
    expect(
      resolveGlanceableStatus(snapshot({ sessions: [{ status: 'busy' }] }), {
        signedOut: true,
        orgInvalid: true,
      })
    ).toBe('signed_out');
  });

  it('org-invalid flag maps to privacy over the snapshot status', () => {
    expect(resolveGlanceableStatus(snapshot({ status: 'stale' }), { orgInvalid: true })).toBe(
      'privacy'
    );
  });

  it('falls back to the snapshot status when no flag is set', () => {
    expect(resolveGlanceableStatus(snapshot({ status: 'waiting' }))).toBe('waiting');
    expect(resolveGlanceableStatus(snapshot({ sessions: [{ status: 'busy' }] }))).toBe('happy');
  });
});

describe('primary rank and locked copy keys', () => {
  it('ranks needs-input, then running, then scheduled, then idle', () => {
    const mixed = snapshot({
      sessions: [
        { status: 'busy' },
        { status: 'busy' },
        { status: 'busy' },
        { status: 'retry' },
        { status: 'question' },
      ],
    });
    // `retry` folds into needs-input, so the question plus the retry make 2.
    expect(primaryGlanceableCount(mixed)).toEqual({
      key: 'glanceable.needsInput',
      kind: 'needsInput',
      count: 2,
    });

    const noInput = snapshot({ sessions: [{ status: 'busy' }, { status: 'idle' }] });
    expect(primaryGlanceableCount(noInput)).toEqual({
      key: 'common.working',
      kind: 'running',
      count: 1,
    });

    const onlyScheduled = snapshot({ sessions: [{ status: 'scheduled' }] });
    expect(primaryGlanceableCount(onlyScheduled)).toEqual({
      key: 'common.scheduled',
      kind: 'scheduled',
      count: 1,
    });

    const onlyIdle = snapshot({ sessions: [{ status: 'idle' }] });
    expect(primaryGlanceableCount(onlyIdle)).toEqual({
      key: 'common.idle',
      kind: 'idle',
      count: 1,
    });

    const onlyRunning = snapshot({ sessions: [{ status: 'busy' }, { status: 'busy' }] });
    expect(primaryGlanceableCount(onlyRunning)).toEqual({
      key: 'common.working',
      kind: 'running',
      count: 2,
    });

    expect(primaryGlanceableCount(snapshot({}))).toBeNull();
  });

  it('maps each non-happy status to its locked copy key', () => {
    expect(glanceableStatusCopyKey(snapshot({ status: 'waiting' }))).toBe('glanceable.waiting');
    expect(glanceableStatusCopyKey(snapshot({}))).toBe('glanceable.empty');
    expect(glanceableStatusCopyKey(snapshot({ status: 'stale' }))).toBe('glanceable.stale');
    expect(glanceableStatusCopyKey(snapshot({ status: 'expired' }))).toBe('glanceable.expired');
    expect(glanceableStatusCopyKey(snapshot({ status: 'signed_out' }))).toBe(
      'glanceable.signedOut'
    );
    expect(glanceableStatusCopyKey(snapshot({ status: 'privacy' }))).toBe('glanceable.privacy');
    expect(glanceableStatusCopyKey(snapshot({ sessions: [{ status: 'busy' }] }))).toBeNull();
  });
});

describe('scheduled count and wake time', () => {
  const WAKE = '2026-09-24T09:00:00.000Z';

  it('draws a scheduled count line with the shared Scheduled key', () => {
    const lines = glanceableCountLines(
      snapshot({ sessions: [{ status: 'scheduled', scheduledAt: WAKE }] })
    );
    expect(lines).toContainEqual({ key: 'common.scheduled', kind: 'scheduled', count: 1 });
    expect(lines.map(line => line.kind)).toEqual(['needsInput', 'running', 'scheduled', 'idle']);
  });

  it('returns the snapshot wake while something is scheduled', () => {
    expect(
      glanceableScheduledAt(snapshot({ sessions: [{ status: 'scheduled', scheduledAt: WAKE }] }))
    ).toBe(WAKE);
  });

  it('returns no wake when nothing is scheduled', () => {
    expect(glanceableScheduledAt(snapshot({ sessions: [{ status: 'busy' }] }))).toBeNull();
  });

  it('drops a carried wake time once the scheduled count falls to zero', () => {
    const woke = {
      ...snapshot({ sessions: [{ status: 'scheduled', scheduledAt: WAKE }] }),
      scheduled: 0,
    };
    expect(woke.scheduledAt).toBe(WAKE);
    expect(glanceableScheduledAt(woke)).toBeNull();
  });

  it('yields no wake time for a scheduled count whose rows carried none', () => {
    const noWake = snapshot({ sessions: [{ status: 'scheduled' }] });
    expect(noWake.scheduled).toBe(1);
    expect(noWake.scheduledAt).toBeNull();
    expect(glanceableScheduledAt(noWake)).toBeNull();
  });
});

describe('numeric spoken label', () => {
  // The keys stand in for translated copy, so this translator answers the list
  // joiner the way a comma-joining catalog does and echoes every other key.
  const echoTranslate = (key: string): string => (key === 'common.listJoiner' ? ', ' : key);

  it('speaks numeric counts then Open agents for happy', () => {
    const happy = snapshot({
      sessions: [{ status: 'busy' }, { status: 'busy' }, { status: 'question' }],
    });
    expect(glanceableSpokenLabel(happy, {}, echoTranslate, String)).toBe(
      '1 glanceable.needsInput, 2 common.working, glanceable.openAgents'
    );
  });

  it('speaks the status word, numeric counts, then Open agents for stale', () => {
    const stale = snapshot({ sessions: [{ status: 'busy' }], status: 'stale' });
    expect(glanceableSpokenLabel(stale, {}, echoTranslate, String)).toBe(
      'glanceable.stale, 1 common.working, glanceable.openAgents'
    );
  });

  it('speaks the status word then Open agents when no counts exist', () => {
    expect(glanceableSpokenLabel(snapshot({}), {}, echoTranslate, String)).toBe(
      'glanceable.empty, glanceable.openAgents'
    );
  });

  it('never speaks a title, organization name, or raw id', () => {
    const spoken = glanceableSpokenLabel(
      snapshot({ sessions: [{ status: 'busy' }] }),
      {},
      echoTranslate,
      String
    );
    expect(spoken).not.toContain('u1');
  });
});

describe('numeric spoken label', () => {
  const copy: Record<string, string> = {
    'glanceable.needsInput': 'Needs input',
    'common.idle': 'Idle',
    'common.working': 'Working',
    'common.scheduled': 'Scheduled',
    'glanceable.waiting': 'Waiting for agents',
    'glanceable.empty': 'No work in progress',
    'glanceable.stale': 'Updates delayed',
    'glanceable.expired': 'Status expired',
    'glanceable.signedOut': 'Sign in to see agents',
    'glanceable.privacy': 'Open Kilo to see agents',
    'glanceable.openAgents': 'Open agents',
    'common.listJoiner': ', ',
  };
  const translate = (key: string): string => copy[key] ?? key;
  const mixed = {
    ...snapshot({ sessions: [{ status: 'busy' }] }),
    needsInput: 2,
    idle: 3,
    running: 4,
  };

  it('speaks each numeric count in rank order before Open agents', () => {
    expect(glanceableSpokenLabel(mixed, {}, translate, String)).toBe(
      '2 Needs input, 4 Working, 3 Idle, Open agents'
    );
  });

  it('speaks the translated stale warning before retained numeric counts', () => {
    expect(glanceableSpokenLabel({ ...mixed, status: 'stale' }, {}, translate, String)).toBe(
      'Updates delayed, 2 Needs input, 4 Working, 3 Idle, Open agents'
    );
  });

  it('speaks stale copy without inventing counts when none remain', () => {
    expect(glanceableSpokenLabel(snapshot({ status: 'stale' }), {}, translate, String)).toBe(
      'Updates delayed, Open agents'
    );
  });

  it.each([
    ['waiting', 'Waiting for agents, Open agents'],
    ['empty', 'No work in progress, Open agents'],
    ['expired', 'Status expired, Open agents'],
    ['signed_out', 'Sign in to see agents, Open agents'],
    ['privacy', 'Open Kilo to see agents, Open agents'],
  ] as const)('hides numeric counts when the status is %s', (status, expected) => {
    expect(glanceableSpokenLabel({ ...mixed, status }, {}, translate, String)).toBe(expected);
  });

  it('keeps signed-out and privacy overrides ahead of stale counts', () => {
    const stale = { ...mixed, status: 'stale' as const };
    expect(
      glanceableSpokenLabel(stale, { signedOut: true, orgInvalid: true }, translate, String)
    ).toBe('Sign in to see agents, Open agents');
    expect(glanceableSpokenLabel(stale, { orgInvalid: true }, translate, String)).toBe(
      'Open Kilo to see agents, Open agents'
    );
  });

  it('separates the spoken parts with the catalog list joiner', () => {
    const ideographic = (key: string): string =>
      key === 'common.listJoiner' ? '、' : translate(key);
    expect(
      glanceableSpokenLabel(
        snapshot({ sessions: [{ status: 'busy' }, { status: 'question' }] }),
        {},
        ideographic,
        String
      )
    ).toBe('1 Needs input、1 Working、Open agents');
  });

  it('speaks counts through the surface formatter', () => {
    expect(glanceableSpokenLabel(mixed, {}, translate, value => `[${value}]`)).toBe(
      '[2] Needs input, [4] Working, [3] Idle, Open agents'
    );
  });
});
