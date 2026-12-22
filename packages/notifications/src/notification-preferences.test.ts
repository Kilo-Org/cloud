import { describe, expect, it } from 'vitest';

import { NOTIFICATION_PREFERENCE_DEFAULTS } from './notification-preferences';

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
});
