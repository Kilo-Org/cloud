import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SESSION_CARD_QUIET_AFTER_MS,
  type SessionLiveActivityContentState,
} from '@kilocode/notifications/schemas';
import { SESSION_LIVE_COMMAND_LIMIT } from '@kilocode/session-ingest-contracts';

import { i18n } from '@/i18n';
import { lightColors } from '@/lib/hooks/theme-colors.generated';

import { formatGlanceableClock } from './count-format';
import { buildSessionNotificationCard } from './session-notification-card';

type ThemeColorsModule = { lightColors: typeof lightColors };

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: true }] }));
vi.mock('@/lib/hooks/theme-colors.generated', async importOriginal => {
  const actual = await importOriginal<ThemeColorsModule>();
  return {
    ...actual,
    lightColors: { ...actual.lightColors, primary: '#010203', warn: '#040506' },
  };
});

const NOW = Date.parse('2026-10-12T10:20:00.000Z');
const SCOPE = { userId: 'user-1', organizationId: null };

function content(
  overrides: Partial<SessionLiveActivityContentState>
): SessionLiveActivityContentState {
  return {
    sessionId: 'session-1',
    title: 'Migrate the billing webhooks',
    statusKind: 'running',
    statusSince: '2026-10-12T10:00:00.000Z',
    scheduledAt: null,
    awaitingPermission: false,
    approvalKey: null,
    updatedAt: '2026-10-12T10:00:00.000Z',
    ...overrides,
  };
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe('buildSessionNotificationCard', () => {
  it('names the stop reason and the stop time on a failed card', () => {
    const card = buildSessionNotificationCard(
      content({ statusKind: 'failed', failure: { kind: 'provider' } }),
      SCOPE
    );

    expect(card.text).toBe(
      `${i18n.t('glanceable.failure.provider')} ${formatGlanceableClock('2026-10-12T10:00:00.000Z')}`
    );
    expect(card.text).not.toContain(i18n.t('common.failed'));
  });

  it('falls back to the plain stop reason when the failure has no class', () => {
    const card = buildSessionNotificationCard(content({ statusKind: 'failed' }), SCOPE);

    expect(card.text.startsWith(i18n.t('glanceable.failure.other'))).toBe(true);
  });

  it('keeps the quiet form armed for the native side after the quiet window has passed', () => {
    const lastActivityAt = new Date(NOW - SESSION_CARD_QUIET_AFTER_MS - 60_000).toISOString();
    const card = buildSessionNotificationCard(content({ lastActivityAt }), SCOPE);

    expect(card).toMatchObject({
      text: i18n.t('common.working'),
      chronometer: true,
      whenMs: Date.parse('2026-10-12T10:00:00.000Z'),
      quietAtMs: Date.parse(lastActivityAt) + SESSION_CARD_QUIET_AFTER_MS,
      quietWhenMs: Date.parse(lastActivityAt),
      quietText: `${i18n.t('common.working')} · ${i18n.t('glanceable.noActivityFor')}`,
    });
  });

  it('arms the quiet form for the native side while the window is still open', () => {
    const lastActivityAt = new Date(NOW - 60_000).toISOString();
    const card = buildSessionNotificationCard(content({ lastActivityAt }), SCOPE);

    expect(card).toMatchObject({
      text: i18n.t('common.working'),
      chronometer: true,
      whenMs: Date.parse('2026-10-12T10:00:00.000Z'),
      quietAtMs: Date.parse(lastActivityAt) + SESSION_CARD_QUIET_AFTER_MS,
      quietWhenMs: Date.parse(lastActivityAt),
      quietText: `${i18n.t('common.working')} · ${i18n.t('glanceable.noActivityFor')}`,
    });
  });

  it('arms no quiet form for a Working card with no known activity', () => {
    const card = buildSessionNotificationCard(content({}), SCOPE);

    expect(card).toMatchObject({ text: i18n.t('common.working'), quietAtMs: 0, quietText: null });
  });

  it('names the absolute wait time on a Needs input card and draws no system time', () => {
    const card = buildSessionNotificationCard(
      content({
        statusKind: 'needsInput',
        statusSince: '2026-10-12T10:16:00.000Z',
        awaitingPermission: true,
        approvalKey: 'a'.repeat(64),
        permissionCommand: 'pnpm test',
      }),
      SCOPE
    );

    expect(card.text).toBe(
      `${i18n.t('glanceable.needsInput')} ${formatGlanceableClock('2026-10-12T10:16:00.000Z')} · pnpm test`
    );
    // No relative age: the native side hides the system time of every card
    // that is not counting up.
    expect(card.chronometer).toBe(false);
    expect(card.text).not.toMatch(/\dm\b/u);
  });

  it('draws the plan count and the cost in the app language digits', async () => {
    // Persian: the test runtime's ICU writes its own digits for it, as Hermes
    // does for Arabic on a device.
    await i18n.changeLanguage('fa');

    const plan = buildSessionNotificationCard(
      content({ plan: { done: 3, total: 7, current: null } }),
      SCOPE
    );
    const cost = buildSessionNotificationCard(
      content({ statusKind: 'idle', costMicrodollars: 840_000 }),
      SCOPE
    );

    expect(plan.subText).toBe(i18n.t('glanceable.planProgress', { done: '۳', total: '۷' }));
    expect(cost.expandedText).toMatch(/[۰-۹]/u);
    expect(cost.expandedText).not.toMatch(/[0-9]/u);
  });

  it('reads the plan count in the order Pashto writes it', async () => {
    await i18n.changeLanguage('ps');

    const card = buildSessionNotificationCard(
      content({ plan: { done: 3, total: 7, current: null } }),
      SCOPE
    );

    // The catalog puts the total inside a circumposition, so the template
    // decides the order and no separator is left to the layout.
    expect(card.subText).toBe('له ۷ څخه ۳');
  });

  it('puts the cost in the expanded-only line and keeps the collapsed header free of it', () => {
    const card = buildSessionNotificationCard(
      content({
        statusKind: 'idle',
        plan: { done: 3, total: 7, current: null },
        costMicrodollars: 840_000,
      }),
      SCOPE
    );

    expect(card.expandedText).toBe('\u2066$0.84\u2069');
    expect(card.subText).toBe(i18n.t('glanceable.planProgress', { done: '3', total: '7' }));
    expect([card.subText, card.text, card.compactText].join(' ')).not.toContain('0.84');
  });

  it.each([
    [3100, '\u2066$0.0031\u2069'],
    [4999, '\u2066$0.0050\u2069'],
    [5000, '\u2066$0.01\u2069'],
    [49, null],
    [1, null],
  ])('draws a small cost of %i microdollars truthfully, or not at all', (micros, expected) => {
    const card = buildSessionNotificationCard(
      content({ statusKind: 'idle', costMicrodollars: micros }),
      SCOPE
    );

    expect(card.expandedText).toBe(expected);
    expect(card.expandedText).not.toBe('$0.00');
  });

  it('carries the account and scope it was followed under without drawing them', () => {
    const card = buildSessionNotificationCard(content({ statusKind: 'needsInput' }), {
      userId: 'user-1',
      organizationId: 'org-1',
    });

    // The record a restore reads back, and nothing the card shows.
    expect(card).toMatchObject({ userId: 'user-1', organizationId: 'org-1' });
    expect(
      [card.title, card.text, card.subText, card.expandedText, card.compactText].join(' ')
    ).not.toMatch(/user-1|org-1/u);
  });

  it('keeps the cost off the header when the session has no plan', () => {
    const card = buildSessionNotificationCard(
      content({ statusKind: 'idle', costMicrodollars: 840_000 }),
      SCOPE
    );

    expect(card.subText).toBeNull();
    expect(card.expandedText).toBe('\u2066$0.84\u2069');
  });

  it('uses the warn token for a waiting card and the primary token otherwise', () => {
    const waiting = buildSessionNotificationCard(content({ statusKind: 'needsInput' }), SCOPE);
    const running = buildSessionNotificationCard(content({ statusKind: 'running' }), SCOPE);

    expect(waiting.color).toBe(lightColors.warn);
    expect(running.color).toBe(lightColors.primary);
  });

  it('offers Approve only when the waiting permission command is shown in full', () => {
    const key = 'a'.repeat(64);
    const permission = (permissionCommand: string | null | undefined) =>
      buildSessionNotificationCard(
        content({
          statusKind: 'needsInput',
          awaitingPermission: true,
          approvalKey: key,
          permissionCommand,
        }),
        SCOPE
      );

    const shown = permission('pnpm test');
    expect(shown).toMatchObject({
      approveLabel: i18n.t('common.approve'),
      approvalKey: key,
      approveCommandShown: true,
      openLabel: i18n.t('glanceable.openSession'),
      openUrl: 'kiloapp:///cloud/sessions/session-1',
    });

    const boundary = permission('x'.repeat(SESSION_LIVE_COMMAND_LIMIT - 1));
    expect(boundary.approveLabel).toBe(i18n.t('common.approve'));
    expect(boundary.approvalKey).toBe(key);
    expect(boundary.approveCommandShown).toBe(true);

    for (const incomplete of [
      undefined,
      null,
      '',
      '   ',
      'pnpm test…',
      'x'.repeat(SESSION_LIVE_COMMAND_LIMIT),
    ]) {
      const card = permission(incomplete);
      expect(card.approveLabel, JSON.stringify(incomplete)).toBeNull();
      expect(card.approvalKey, JSON.stringify(incomplete)).toBeNull();
      expect(card.approveCommandShown, JSON.stringify(incomplete)).toBe(false);
      expect(card.openLabel).toBe(i18n.t('glanceable.openSession'));
      expect(card.openUrl).toBe('kiloapp:///cloud/sessions/session-1');
    }
  });

  it('omits Approve for a full command when the wait is not awaiting permission', () => {
    const card = buildSessionNotificationCard(
      content({
        statusKind: 'needsInput',
        awaitingPermission: false,
        approvalKey: 'a'.repeat(64),
        permissionCommand: 'pnpm test',
      }),
      SCOPE
    );

    expect(card.approveLabel).toBeNull();
    expect(card.approvalKey).toBeNull();
    expect(card.approveCommandShown).toBe(false);
  });
});
