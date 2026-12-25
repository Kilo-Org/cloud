import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import {
  applyAgentPushOptimistic,
  DEFAULT_NOTIFICATION_PREFERENCE,
  type NotificationPreferences,
  rollbackAgentPushOptimistic,
} from './agent-push-preference';

const key = ['user', 'getNotificationPreferences'] as const;

afterEach(() => {
  setSignOutActive(false);
});

function fullRow(overrides: Partial<NotificationPreferences> = {}): NotificationPreferences {
  return {
    agentAttention: DEFAULT_NOTIFICATION_PREFERENCE,
    agentUpdates: DEFAULT_NOTIFICATION_PREFERENCE,
    sessionStatus: DEFAULT_NOTIFICATION_PREFERENCE,
    balanceAlerts: DEFAULT_NOTIFICATION_PREFERENCE,
    spendAlerts: DEFAULT_NOTIFICATION_PREFERENCE,
    securityFindings: DEFAULT_NOTIFICATION_PREFERENCE,
    agentPushEnabled: DEFAULT_NOTIFICATION_PREFERENCE,
    ...overrides,
  };
}

describe('agent push optimistic rollback session fence', () => {
  it('does not roll back after an account switch even when the new account has the same value', async () => {
    const qc = new QueryClient();
    qc.setQueryData(key, fullRow({ agentAttention: true }));

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });

    // The next account's cache carries the same category value the previous
    // account optimistically wrote, so only the auth-epoch fence stops the
    // previous account's failure from restoring `true`. The other category
    // differs so the cache is genuinely replaced instead of structurally shared.
    bumpAuthEpoch();
    const nextAccount = fullRow({ agentAttention: false, agentUpdates: false });
    qc.setQueryData(key, nextAccount);

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toEqual(nextAccount);
  });

  it('does not roll back while sign-out is active', async () => {
    const qc = new QueryClient();
    qc.setQueryData(key, fullRow({ agentAttention: true }));

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });

    setSignOutActive(true);
    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect((qc.getQueryData(key) as NotificationPreferences).agentAttention).toBe(false);
  });

  it('still rolls back a same-account failure after another account write', async () => {
    const qc = new QueryClient();
    qc.setQueryData(key, fullRow({ agentAttention: true }));

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toEqual(fullRow({ agentAttention: true }));
  });
});
