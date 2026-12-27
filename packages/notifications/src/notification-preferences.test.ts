import { describe, expect, it } from 'vitest';

import { DEFAULT_NOTIFICATION_PREVIEW_MODE } from '@kilocode/app-shared/control-plane';

import { NOTIFICATION_CATEGORY_KEYS } from './notification-categories';
import {
  NOTIFICATION_PREFERENCE_COLUMNS,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  NOTIFICATION_PREVIEW_MODES,
  NotificationPreferenceUpdateSchema,
  NotificationPreviewsSchema,
} from './notification-preferences';

describe('NOTIFICATION_PREFERENCE_DEFAULTS', () => {
  it('keeps every category enabled and previews generic when a user has no row', () => {
    expect(NOTIFICATION_PREFERENCE_DEFAULTS).toEqual({
      chatMessages: true,
      agentAttention: true,
      agentUpdates: true,
      sessionStatus: true,
      kiloclawActivity: true,
      balanceAlerts: true,
      spendAlerts: true,
      securityFindings: true,
      notificationPreviews: 'generic',
    });
  });

  it('derives defaults, columns and update input from the canonical vocabularies', () => {
    expect([...NOTIFICATION_PREVIEW_MODES]).toEqual(['generic', 'full']);
    expect(NOTIFICATION_PREFERENCE_DEFAULTS.notificationPreviews).toBe(
      NOTIFICATION_PREVIEW_MODES[0]
    );
    expect(DEFAULT_NOTIFICATION_PREVIEW_MODE).toBe(NOTIFICATION_PREVIEW_MODES[0]);
    expect(DEFAULT_NOTIFICATION_PREVIEW_MODE).toBe('generic');
    expect(Object.keys(NOTIFICATION_PREFERENCE_COLUMNS)).toEqual([...NOTIFICATION_CATEGORY_KEYS]);
    expect(Object.keys(NOTIFICATION_PREFERENCE_DEFAULTS)).toEqual([
      ...NOTIFICATION_CATEGORY_KEYS,
      'notificationPreviews',
    ]);
    expect(NotificationPreviewsSchema.options).toEqual([...NOTIFICATION_PREVIEW_MODES]);

    for (const key of NOTIFICATION_CATEGORY_KEYS) {
      expect(NOTIFICATION_PREFERENCE_DEFAULTS[key]).toBe(true);
      expect(NotificationPreferenceUpdateSchema.safeParse({ [key]: false }).success).toBe(true);
    }
    expect(
      NotificationPreferenceUpdateSchema.safeParse({
        notificationPreviews: NOTIFICATION_PREVIEW_MODES[1],
        agentPushEnabled: true,
      }).success
    ).toBe(true);
    expect(
      NotificationPreferenceUpdateSchema.safeParse({ notificationPreviews: 'stale' }).success
    ).toBe(false);
  });
});
