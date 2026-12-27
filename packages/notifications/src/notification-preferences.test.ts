import { describe, expect, it } from 'vitest';

import { DEFAULT_NOTIFICATION_PREVIEW_MODE } from '@kilocode/app-shared/control-plane';

import { NOTIFICATION_CATEGORY_KEYS } from './notification-categories';
import {
  NOTIFICATION_PREFERENCE_COLUMNS,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  NOTIFICATION_PREVIEW_MODES,
  NotificationPreferenceUpdateSchema,
  NotificationPreviewsSchema,
  PUSH_PREFERENCE_CATEGORY_BY_TYPE,
  notificationPreferenceCategoryForPushData,
} from './notification-preferences';
import { pushDataSchema, type PushData } from './push-data';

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

describe('notificationPreferenceCategoryForPushData', () => {
  it('declares a category for every push kind in the schema', () => {
    const allPushKinds = pushDataSchema.options.map(option => option.shape.type.value).sort();
    expect(Object.keys(PUSH_PREFERENCE_CATEGORY_BY_TYPE).sort()).toEqual(allPushKinds);
  });

  it('maps every push kind to its single settings category', () => {
    const cases: { data: PushData; category: string | null }[] = [
      {
        data: { type: 'cloud_agent_session', cliSessionId: 'session', category: 'attention' },
        category: 'agentAttention',
      },
      {
        data: { type: 'cloud_agent_session', cliSessionId: 'session', category: 'status' },
        category: 'sessionStatus',
      },
      { data: { type: 'cloud_agent_session', cliSessionId: 'session' }, category: 'sessionStatus' },
      { data: { type: 'agent_briefing', url: '/agent-briefing' }, category: null },
      { data: { type: 'low_balance', organizationId: 'org' }, category: 'balanceAlerts' },
      { data: { type: 'spend_alert', scope: 'personal' }, category: 'spendAlerts' },
      {
        data: { type: 'security_finding', findingId: 'finding', scope: 'personal' },
        category: 'securityFindings',
      },
      {
        data: {
          type: 'security_lifecycle',
          event: 'remediation_queued',
          findingId: 'finding',
          scope: 'personal',
        },
        category: 'securityFindings',
      },
      { data: { type: 'account_security', event: 'new_sign_in' }, category: null },
      { data: { type: 'active_agents_glanceable' } as unknown as PushData, category: null },
      { data: { type: 'session_live_update' } as unknown as PushData, category: null },
    ];

    for (const { data, category } of cases) {
      expect(notificationPreferenceCategoryForPushData(data)).toBe(category);
    }
  });

  it('resolves an unknown runtime kind to no category', () => {
    expect(
      notificationPreferenceCategoryForPushData({ type: 'future_kind' } as unknown as PushData)
    ).toBeNull();
    expect(
      notificationPreferenceCategoryForPushData({ type: 'toString' } as unknown as PushData)
    ).toBeNull();
  });
});
