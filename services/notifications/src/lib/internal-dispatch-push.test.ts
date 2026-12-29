import { describe, expect, it, vi } from 'vitest';

import {
  pushDataSchema,
  type DispatchPushInput,
  type DispatchPushOutcome,
  type InternalDispatchAccountSecurityRequest,
  type InternalDispatchLowBalanceRequest,
  type InternalDispatchSecurityFindingRequest,
  type InternalDispatchSecurityLifecycleRequest,
  type InternalDispatchSpendAlertRequest,
} from '@kilocode/notifications';

import type { UserNotificationPreferences } from './cloud-agent-session-push';
import {
  DISPATCH_ERROR_MESSAGES,
  DISPATCH_ERROR_PREFIXES,
  formatAcceptedBookkeepingFailedError,
  formatExpoTicketRejectedError,
} from './dispatch-error';
import { dispatchInternalPushCore, type InternalDispatchDeps } from './internal-dispatch-push';
import {
  AGENT_BRIEFING_PUSH_IDEMPOTENCY_TTL_MS,
  ORDINARY_PUSH_IDEMPOTENCY_TTL_MS,
  pushIdempotencyStorageKey,
  pushIdempotencyTtlMs,
} from './push-idempotency';

describe('dispatch error wire contract', () => {
  it('pins the shared message strings to their deployed wire values', () => {
    expect(DISPATCH_ERROR_PREFIXES).toEqual({
      expoTicketRejected: 'Expo rejected',
      acceptedBookkeepingFailed: 'Accepted push bookkeeping failed',
    });
    expect(DISPATCH_ERROR_MESSAGES).toEqual({
      briefingEligibilityReadFailed: 'Briefing eligibility read failed',
      unclassifiedTicketOutcome: 'Expo returned no classified push ticket outcomes',
    });
  });

  it('formats ticket rejection errors with singular and plural counts', () => {
    expect(formatExpoTicketRejectedError(1)).toBe('Expo rejected 1 push ticket');
    expect(formatExpoTicketRejectedError(2)).toBe('Expo rejected 2 push tickets');
  });

  it('formats accepted bookkeeping failures with the diagnostic suffix', () => {
    expect(formatAcceptedBookkeepingFailedError('connection reset')).toBe(
      'Accepted push bookkeeping failed: connection reset'
    );
  });
});

const ALL_ON: UserNotificationPreferences = {
  agentPushEnabled: true,
  agentAttentionEnabled: true,
  sessionStatusEnabled: true,
  balanceAlertsEnabled: true,
  spendAlertsEnabled: true,
  securityFindingsEnabled: true,
};

function lowBalance(
  overrides: Partial<InternalDispatchLowBalanceRequest> = {}
): InternalDispatchLowBalanceRequest {
  return {
    kind: 'low_balance',
    recipientUserIds: ['user-a', 'user-b'],
    organizationId: 'org-1',
    organizationName: 'Acme Corp',
    minimumBalanceUsd: 10,
    ...overrides,
  };
}

function securityFinding(
  overrides: Partial<InternalDispatchSecurityFindingRequest> = {}
): InternalDispatchSecurityFindingRequest {
  return {
    kind: 'security_finding',
    recipientUserId: 'user-a',
    notificationId: 'notif-1',
    findingId: 'finding-1',
    scope: 'org-1',
    notificationKind: 'new_finding',
    severity: 'critical',
    repoFullName: 'acme/api',
    title: 'SQL injection in login',
    ...overrides,
  };
}

function securityLifecycle(
  overrides: Partial<InternalDispatchSecurityLifecycleRequest> = {}
): InternalDispatchSecurityLifecycleRequest {
  return {
    kind: 'security_lifecycle',
    event: 'remediation_pr_opened',
    findingId: 'finding-1',
    scope: 'org-1',
    remediationId: 'remediation-1',
    prUrl: 'https://github.com/acme/api/pull/42',
    recipientUserIds: ['user-a', 'user-b'],
    ...overrides,
  };
}

function spendAlert(
  overrides: Partial<InternalDispatchSpendAlertRequest> = {}
): InternalDispatchSpendAlertRequest {
  return {
    kind: 'spend_alert',
    recipientUserIds: ['user-a', 'user-b'],
    scope: 'organization',
    organizationId: 'org-1',
    alertKind: 'threshold',
    scopeName: 'Acme Corp',
    amountUsd: 42.5,
    thresholdUsd: 40,
    dedupeKey: 'org:org-1:threshold:push:2026-01-01T00:00:00.000Z:armed',
    ...overrides,
  };
}

function accountSecurity(
  overrides: Partial<InternalDispatchAccountSecurityRequest> = {}
): InternalDispatchAccountSecurityRequest {
  return {
    kind: 'account_security',
    recipientUserId: 'user-a',
    event: 'passkey_added',
    idempotencyKey: 'passkey_added:event-digest',
    origin: { actor: 'owner', device: 'Chrome on macOS', location: 'Berlin, DE' },
    ...overrides,
  };
}

function expectedSpendAlertInput(userId: string): DispatchPushInput {
  return {
    userId,
    presenceContext: null,
    idempotencyKey:
      'spend-alert:organization:org-1:threshold:40:org:org-1:threshold:push:2026-01-01T00:00:00.000Z:armed',
    badge: null,
    push: {
      title: 'Spend alert',
      body: 'Acme Corp spend crossed $42.5',
      i18nKey: 'internal.spendAlert',
      i18nParams: { scopeName: 'Acme Corp', amountUsd: '42.5' },
      data: { type: 'spend_alert', scope: 'organization', organizationId: 'org-1' },
      sound: 'default',
      priority: 'high',
    },
  };
}

function expectedLowBalanceInput(userId: string): DispatchPushInput {
  return {
    userId,
    presenceContext: null,
    idempotencyKey: 'low-balance:org-1',
    badge: null,
    push: {
      title: 'Low balance alert',
      body: 'Acme Corp balance fell below $10',
      i18nKey: 'internal.lowBalance',
      i18nParams: { organizationName: 'Acme Corp', minimumBalanceUsd: '10' },
      data: { type: 'low_balance', organizationId: 'org-1' },
      sound: 'default',
      priority: 'high',
    },
  };
}

function fakeDeps(
  options: {
    preferences?:
      | UserNotificationPreferences
      | null
      | ((userId: string) => UserNotificationPreferences | null);
    preferencesThrows?: boolean | ((userId: string) => boolean);
    dispatchPush?: (input: DispatchPushInput) => Promise<DispatchPushOutcome>;
  } = {}
): {
  deps: InternalDispatchDeps;
  calls: { dispatchPushInputs: DispatchPushInput[]; preferenceBatches: string[][] };
} {
  const calls = {
    dispatchPushInputs: [] as DispatchPushInput[],
    preferenceBatches: [] as string[][],
  };

  const readPreferencesBatch: InternalDispatchDeps['readPreferencesBatch'] = async userIds => {
    calls.preferenceBatches.push([...userIds]);
    for (const userId of userIds) {
      const throws =
        typeof options.preferencesThrows === 'function'
          ? options.preferencesThrows(userId)
          : (options.preferencesThrows ?? false);
      if (throws) throw new Error('prefs db down');
    }

    const preferences = new Map<string, UserNotificationPreferences>();
    for (const userId of userIds) {
      let row: UserNotificationPreferences | null;
      if (typeof options.preferences === 'function') {
        row = options.preferences(userId);
      } else if (options.preferences === null) {
        row = null;
      } else {
        row = options.preferences ?? ALL_ON;
      }
      if (row !== null) preferences.set(userId, row);
    }
    return preferences;
  };

  const dispatchPush =
    options.dispatchPush ??
    (async () => ({ kind: 'delivered' as const, tokenCount: 1 }) satisfies DispatchPushOutcome);

  const deps: InternalDispatchDeps = {
    readPreferencesBatch,
    getRecipientDOStub: () => ({
      dispatchPush: async (input: DispatchPushInput) => {
        calls.dispatchPushInputs.push(input);
        return dispatchPush(input);
      },
    }),
  };

  return { deps, calls };
}

describe('dispatchInternalPushCore', () => {
  it('routes briefing dispatch through the user DO with only the local date in its identity', async () => {
    const { deps, calls } = fakeDeps({ preferencesThrows: true });
    const result = await dispatchInternalPushCore(
      {
        kind: 'agent_briefing',
        userId: 'oauth/github/123',
        localDate: '2026-10-15',
        expiresAt: '2026-10-15T12:00:00.000Z',
      },
      deps
    );

    expect(result.perRecipient).toEqual([{ userId: 'oauth/github/123', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toEqual([
      {
        userId: 'oauth/github/123',
        presenceContext: null,
        idempotencyKey: 'agent-briefing:2026-10-15',
        agentBriefing: { localDate: '2026-10-15', expiresAt: '2026-10-15T12:00:00.000Z' },
        badge: null,
        push: {
          title: 'Kilo',
          body: 'Your agent brief is ready',
          data: { type: 'agent_briefing', url: '/agent-briefing' },
          sound: 'default',
          priority: 'default',
        },
      },
    ]);
  });

  it('derives briefing storage key and retention TTL from the dispatched idempotency key', async () => {
    const { deps, calls } = fakeDeps();
    await dispatchInternalPushCore(
      {
        kind: 'agent_briefing',
        userId: 'user-a',
        localDate: '2026-10-15',
        expiresAt: '2026-10-15T12:00:00.000Z',
      },
      deps
    );
    const idempotencyKey = calls.dispatchPushInputs[0]?.idempotencyKey;
    expect(idempotencyKey).toBeDefined();
    const storageKey = pushIdempotencyStorageKey(idempotencyKey!);
    expect(storageKey).toBe('idem:agent-briefing:2026-10-15');
    expect(pushIdempotencyTtlMs(storageKey)).toBe(AGENT_BRIEFING_PUSH_IDEMPOTENCY_TTL_MS);
    expect(AGENT_BRIEFING_PUSH_IDEMPOTENCY_TTL_MS).toBe(48 * 60 * 60 * 1000);
    expect(pushIdempotencyTtlMs(pushIdempotencyStorageKey('low-balance:org-1'))).toBe(
      ORDINARY_PUSH_IDEMPOTENCY_TTL_MS
    );
  });

  it.each(['suppressed_preference', 'suppressed_expired', 'suppressed_access'] as const)(
    'preserves the live briefing gate outcome %s',
    async kind => {
      const { deps } = fakeDeps({ dispatchPush: async () => ({ kind }) });
      const result = await dispatchInternalPushCore(
        {
          kind: 'agent_briefing',
          userId: 'user-a',
          localDate: '2026-10-15',
          expiresAt: '2026-10-15T12:00:00.000Z',
        },
        deps
      );
      expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: kind }]);
    }
  );

  it('low_balance happy path: dispatches both recipients with exact DispatchPushInput', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(lowBalance(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'delivered' },
      { userId: 'user-b', outcome: 'delivered' },
    ]);
    expect(calls.dispatchPushInputs).toEqual([
      expectedLowBalanceInput('user-a'),
      expectedLowBalanceInput('user-b'),
    ]);
  });

  it('suppresses low_balance when balanceAlertsEnabled is false (no DO call)', async () => {
    const { deps, calls } = fakeDeps({
      preferences: { ...ALL_ON, balanceAlertsEnabled: false },
    });
    const result = await dispatchInternalPushCore(lowBalance(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'suppressed_preference' },
      { userId: 'user-b', outcome: 'suppressed_preference' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(0);
  });

  it('suppresses security_finding when securityFindingsEnabled is false (no DO call)', async () => {
    const { deps, calls } = fakeDeps({
      preferences: { ...ALL_ON, securityFindingsEnabled: false },
    });
    const result = await dispatchInternalPushCore(securityFinding(), deps);

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'suppressed_preference' }]);
    expect(calls.dispatchPushInputs).toHaveLength(0);
  });

  it('low_balance reads only balanceAlertsEnabled (ignores all other categories)', async () => {
    const { deps, calls } = fakeDeps({
      preferences: {
        ...ALL_ON,
        agentPushEnabled: false,
        agentAttentionEnabled: false,
        sessionStatusEnabled: false,
        securityFindingsEnabled: false,
        balanceAlertsEnabled: true,
      },
    });
    const result = await dispatchInternalPushCore(
      lowBalance({ recipientUserIds: ['user-a'] }),
      deps
    );

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
  });

  it('security_finding reads only securityFindingsEnabled (ignores all other categories)', async () => {
    const { deps, calls } = fakeDeps({
      preferences: {
        ...ALL_ON,
        agentPushEnabled: false,
        agentAttentionEnabled: false,
        sessionStatusEnabled: false,
        balanceAlertsEnabled: false,
        securityFindingsEnabled: true,
      },
    });
    const result = await dispatchInternalPushCore(securityFinding(), deps);

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
  });

  it('null prefs row is default-on and dispatches', async () => {
    const { deps, calls } = fakeDeps({ preferences: null });
    const result = await dispatchInternalPushCore(
      lowBalance({ recipientUserIds: ['user-a'] }),
      deps
    );

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
    expect(calls.dispatchPushInputs[0]).toEqual(expectedLowBalanceInput('user-a'));
  });

  it('readPreferences throw → failed with zero dispatchPush calls', async () => {
    const { deps, calls } = fakeDeps({ preferencesThrows: true });
    const result = await dispatchInternalPushCore(
      lowBalance({ recipientUserIds: ['user-a'] }),
      deps
    );

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'failed', reason: 'preference_read_failed' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(0);
  });

  it('readPreferences throw (security_finding) → failed with zero dispatchPush calls', async () => {
    const { deps, calls } = fakeDeps({ preferencesThrows: true });
    const result = await dispatchInternalPushCore(securityFinding(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'failed', reason: 'preference_read_failed' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(0);
  });

  it('mixed recipients: one disabled, one enabled', async () => {
    const { deps, calls } = fakeDeps({
      preferences: userId =>
        userId === 'user-a' ? { ...ALL_ON, balanceAlertsEnabled: false } : ALL_ON,
    });
    const result = await dispatchInternalPushCore(lowBalance(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'suppressed_preference' },
      { userId: 'user-b', outcome: 'delivered' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
    expect(calls.dispatchPushInputs[0]).toEqual(expectedLowBalanceInput('user-b'));
  });

  it.each([
    {
      notificationKind: 'new_finding' as const,
      severity: 'critical',
      expectedTitle: 'New security finding (Critical)',
      expectedI18nKey: 'internal.securityFindingNew',
    },
    {
      notificationKind: 'sla_warning' as const,
      severity: 'high',
      expectedTitle: 'SLA warning',
      expectedI18nKey: 'internal.securityFindingSlaWarning',
    },
    {
      notificationKind: 'sla_breach' as const,
      severity: 'medium',
      expectedTitle: 'SLA breach',
      expectedI18nKey: 'internal.securityFindingSlaBreach',
    },
  ])(
    'security_finding $notificationKind copy is exact',
    async ({ notificationKind, severity, expectedTitle, expectedI18nKey }) => {
      const { deps, calls } = fakeDeps();
      const input = securityFinding({ notificationKind, severity, title: 'XSS in admin' });
      const result = await dispatchInternalPushCore(input, deps);

      expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
      expect(calls.dispatchPushInputs).toHaveLength(1);
      expect(calls.dispatchPushInputs[0]).toEqual({
        userId: 'user-a',
        presenceContext: null,
        idempotencyKey: 'security-finding:notif-1',
        badge: null,
        push: {
          title: expectedTitle,
          body: 'XSS in admin in acme/api',
          i18nKey: expectedI18nKey,
          i18nParams: {
            severity,
            findingTitle: 'XSS in admin',
            repoFullName: 'acme/api',
          },
          data: {
            type: 'security_finding',
            findingId: 'finding-1',
            scope: 'org-1',
          },
          sound: 'default',
          priority: 'high',
        },
      } satisfies DispatchPushInput);
    }
  );

  it('security_finding keeps a severity this build does not know in the stored title', async () => {
    const { deps, calls } = fakeDeps();
    const input = securityFinding({ severity: 'moderate', title: 'XSS in admin' });
    const result = await dispatchInternalPushCore(input, deps);

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
    expect(calls.dispatchPushInputs[0]?.push.title).toBe('New security finding (moderate)');
    expect(calls.dispatchPushInputs[0]?.push.i18nParams).toEqual({
      severity: 'moderate',
      findingTitle: 'XSS in admin',
      repoFullName: 'acme/api',
    });
  });

  it('security_finding with ghsaId set uses advisory-identity idempotency key', async () => {
    const { deps, calls } = fakeDeps();
    const input = securityFinding({ ghsaId: 'GHSA-abcd-1234' });
    const result = await dispatchInternalPushCore(input, deps);

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
    expect(calls.dispatchPushInputs[0].idempotencyKey).toBe(
      'security-finding:acme/api:GHSA-abcd-1234:new_finding'
    );
  });

  it.each([undefined, null])(
    'security_finding with ghsaId %s falls back to per-notificationId key',
    async ghsaId => {
      const { deps, calls } = fakeDeps();
      const input = securityFinding({ ghsaId } as Partial<InternalDispatchSecurityFindingRequest>);
      const result = await dispatchInternalPushCore(input, deps);

      expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
      expect(calls.dispatchPushInputs).toHaveLength(1);
      expect(calls.dispatchPushInputs[0].idempotencyKey).toBe('security-finding:notif-1');
    }
  );

  it('two sibling findings with same ghsaId+repo+kind share one idempotency key', async () => {
    const { deps, calls } = fakeDeps();
    await dispatchInternalPushCore(
      securityFinding({ notificationId: 'notif-1', ghsaId: 'GHSA-abcd-1234' }),
      deps
    );
    await dispatchInternalPushCore(
      securityFinding({ notificationId: 'notif-2', ghsaId: 'GHSA-abcd-1234' }),
      deps
    );

    expect(calls.dispatchPushInputs).toHaveLength(2);
    expect(calls.dispatchPushInputs[0].idempotencyKey).toBe(
      calls.dispatchPushInputs[1].idempotencyKey
    );
  });

  it('dispatchPush reject → failed', async () => {
    // Pre-attach a no-op catch so the workers vitest pool does not flag the
    // intentional rejection as unhandled; the core still observes it via await.
    const rejected = Promise.reject(new Error('transport down'));
    void rejected.catch(() => {});
    const { deps, calls } = fakeDeps({
      dispatchPush: () => rejected,
    });
    const result = await dispatchInternalPushCore(securityFinding(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'failed', reason: 'dispatch_rejected' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
  });

  it.each([
    { error: 'Expo rejected 1 push ticket', expectedReason: 'expo_ticket_rejected' },
    {
      error: 'Briefing eligibility read failed',
      expectedReason: 'eligibility_read_failed',
    },
    {
      error: 'Accepted push bookkeeping failed: connection reset',
      expectedReason: 'delivery_bookkeeping_failed',
    },
    {
      error: 'Expo returned no classified push ticket outcomes',
      expectedReason: 'unclassified_ticket_outcome',
    },
    { error: 'fetch failed', expectedReason: 'send_failed' },
  ])(
    'DO failure "$error" is reported with stable reason $expectedReason',
    async ({ error, expectedReason }) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { deps } = fakeDeps({
        dispatchPush: async () => ({ kind: 'failed' as const, error }),
      });
      const result = await dispatchInternalPushCore(securityFinding(), deps);

      expect(result.perRecipient).toEqual([
        { userId: 'user-a', outcome: 'failed', reason: expectedReason },
      ]);
      // The raw DO error stays in worker logs only; the client sees the token.
      expect(warnSpy).toHaveBeenCalledWith(
        'Internal dispatch push delivery failed',
        expect.objectContaining({ kind: 'security_finding', reason: expectedReason, error })
      );
      warnSpy.mockRestore();
    }
  );

  it('passes through DO outcomes duplicate and no_tokens', async () => {
    const outcomes: Record<string, DispatchPushOutcome> = {
      'user-a': { kind: 'duplicate' },
      'user-b': { kind: 'no_tokens' },
    };
    const { deps } = fakeDeps({
      dispatchPush: async input => outcomes[input.userId]!,
    });
    const result = await dispatchInternalPushCore(lowBalance(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'duplicate' },
      { userId: 'user-b', outcome: 'no_tokens' },
    ]);
  });

  it('dedups duplicate recipient ids in low_balance to one call', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(
      lowBalance({ recipientUserIds: ['user-a', 'user-a', 'user-b', 'user-a'] }),
      deps
    );

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'delivered' },
      { userId: 'user-b', outcome: 'delivered' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(2);
    expect(calls.dispatchPushInputs.map(i => i.userId)).toEqual(['user-a', 'user-b']);
  });

  it('security_lifecycle dispatches all recipients with a payload that validates', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(securityLifecycle(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'delivered' },
      { userId: 'user-b', outcome: 'delivered' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(2);
    for (const input of calls.dispatchPushInputs) {
      expect(input.push.data).toEqual({
        type: 'security_lifecycle',
        event: 'remediation_pr_opened',
        findingId: 'finding-1',
        scope: 'org-1',
        remediationId: 'remediation-1',
        prUrl: 'https://github.com/acme/api/pull/42',
      });
      expect(pushDataSchema.safeParse(input.push.data).success).toBe(true);
    }
    expect(calls.dispatchPushInputs[0]).toEqual({
      userId: 'user-a',
      presenceContext: null,
      idempotencyKey: 'security-lifecycle:finding-1:remediation_pr_opened:remediation-1',
      badge: null,
      push: {
        title: 'Kilo',
        body: 'A security check has an update',
        i18nKey: 'internal.securityLifecycle',
        data: {
          type: 'security_lifecycle',
          event: 'remediation_pr_opened',
          findingId: 'finding-1',
          scope: 'org-1',
          remediationId: 'remediation-1',
          prUrl: 'https://github.com/acme/api/pull/42',
        },
        sound: 'default',
        priority: 'high',
      },
    } satisfies DispatchPushInput);
  });

  it('security_lifecycle omits optional fields when absent and still validates', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(
      securityLifecycle({
        event: 'analysis_completed',
        remediationId: undefined,
        prUrl: undefined,
        recipientUserIds: ['user-a'],
      }),
      deps
    );

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
    expect(calls.dispatchPushInputs[0].push.data).toEqual({
      type: 'security_lifecycle',
      event: 'analysis_completed',
      findingId: 'finding-1',
      scope: 'org-1',
    });
    expect(pushDataSchema.safeParse(calls.dispatchPushInputs[0].push.data).success).toBe(true);
    expect(calls.dispatchPushInputs[0].idempotencyKey).toBe(
      'security-lifecycle:finding-1:analysis_completed:none'
    );
  });

  it('suppresses security_lifecycle when securityFindingsEnabled is false (no DO call)', async () => {
    const { deps, calls } = fakeDeps({
      preferences: { ...ALL_ON, securityFindingsEnabled: false },
    });
    const result = await dispatchInternalPushCore(securityLifecycle(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'suppressed_preference' },
      { userId: 'user-b', outcome: 'suppressed_preference' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(0);
  });

  it('security_lifecycle reads only securityFindingsEnabled (ignores all other categories)', async () => {
    const { deps, calls } = fakeDeps({
      preferences: {
        ...ALL_ON,
        agentPushEnabled: false,
        agentAttentionEnabled: false,
        sessionStatusEnabled: false,
        balanceAlertsEnabled: false,
        securityFindingsEnabled: true,
      },
    });
    const result = await dispatchInternalPushCore(
      securityLifecycle({ recipientUserIds: ['user-a'] }),
      deps
    );

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
  });

  it('dedups duplicate recipient ids in security_lifecycle to one call', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(
      securityLifecycle({ recipientUserIds: ['user-a', 'user-a', 'user-b'] }),
      deps
    );

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'delivered' },
      { userId: 'user-b', outcome: 'delivered' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(2);
  });

  it('spend_alert dispatches every recipient with an exact, schema-valid payload', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(spendAlert(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'delivered' },
      { userId: 'user-b', outcome: 'delivered' },
    ]);
    expect(calls.dispatchPushInputs).toEqual([
      expectedSpendAlertInput('user-a'),
      expectedSpendAlertInput('user-b'),
    ]);
    for (const input of calls.dispatchPushInputs) {
      expect(pushDataSchema.safeParse(input.push.data).success).toBe(true);
    }
  });

  it('spend_alert personal scope omits organizationId and keys on the personal scope', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(
      spendAlert({
        scope: 'personal',
        organizationId: undefined,
        scopeName: 'you',
        alertKind: 'anomaly',
        recipientUserIds: ['user-a'],
      }),
      deps
    );

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs[0]!.idempotencyKey).toBe(
      'spend-alert:personal:personal:anomaly:40:org:org-1:threshold:push:2026-01-01T00:00:00.000Z:armed'
    );
    expect(calls.dispatchPushInputs[0]!.push.data).toEqual({
      type: 'spend_alert',
      scope: 'personal',
    });
    expect(pushDataSchema.safeParse(calls.dispatchPushInputs[0]!.push.data).success).toBe(true);
  });

  it('spend_alert stays one alert per crossing: the same threshold shares one idempotency key', async () => {
    const { deps, calls } = fakeDeps();
    await dispatchInternalPushCore(spendAlert({ recipientUserIds: ['user-a'] }), deps);
    // A re-evaluated sweep with a grown total must dedupe to the same key.
    await dispatchInternalPushCore(
      spendAlert({ recipientUserIds: ['user-a'], amountUsd: 61.25 }),
      deps
    );

    expect(calls.dispatchPushInputs).toHaveLength(2);
    expect(calls.dispatchPushInputs[0]!.idempotencyKey).toBe(
      calls.dispatchPushInputs[1]!.idempotencyKey
    );
  });

  it('crossing a different threshold is a distinct alert', async () => {
    const { deps, calls } = fakeDeps();
    await dispatchInternalPushCore(
      spendAlert({ recipientUserIds: ['user-a'], thresholdUsd: 40 }),
      deps
    );
    await dispatchInternalPushCore(
      spendAlert({ recipientUserIds: ['user-a'], thresholdUsd: 80 }),
      deps
    );

    expect(calls.dispatchPushInputs).toHaveLength(2);
    expect(calls.dispatchPushInputs[0]!.idempotencyKey).not.toBe(
      calls.dispatchPushInputs[1]!.idempotencyKey
    );
  });

  it('a new firing episode at the same threshold is a distinct alert', async () => {
    const { deps, calls } = fakeDeps();
    await dispatchInternalPushCore(
      spendAlert({
        recipientUserIds: ['user-a'],
        dedupeKey: 'org:org-1:threshold:push:hour-1:armed',
      }),
      deps
    );
    // The condition cleared and crossed again inside the DO's one-hour
    // idempotency window: the outbox row (and its episode key) is new, so the
    // push must send instead of being dropped as a duplicate of the first.
    await dispatchInternalPushCore(
      spendAlert({
        recipientUserIds: ['user-a'],
        dedupeKey: 'org:org-1:threshold:push:hour-1:2026-01-01T00:00:00.000Z',
      }),
      deps
    );

    expect(calls.dispatchPushInputs).toHaveLength(2);
    expect(calls.dispatchPushInputs[0]!.idempotencyKey).not.toBe(
      calls.dispatchPushInputs[1]!.idempotencyKey
    );
  });

  it('suppresses spend_alert when spendAlertsEnabled is false (no DO call)', async () => {
    const { deps, calls } = fakeDeps({
      preferences: { ...ALL_ON, spendAlertsEnabled: false },
    });
    const result = await dispatchInternalPushCore(spendAlert(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'suppressed_preference' },
      { userId: 'user-b', outcome: 'suppressed_preference' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(0);
  });

  it('spend_alert reads only spendAlertsEnabled (ignores all other categories)', async () => {
    const { deps, calls } = fakeDeps({
      preferences: {
        ...ALL_ON,
        agentPushEnabled: false,
        agentAttentionEnabled: false,
        sessionStatusEnabled: false,
        balanceAlertsEnabled: false,
        securityFindingsEnabled: false,
        spendAlertsEnabled: true,
      },
    });
    const result = await dispatchInternalPushCore(
      spendAlert({ recipientUserIds: ['user-a'] }),
      deps
    );

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
  });

  it('a preference-read throw fails closed for the whole recipient set', async () => {
    // The preference read throws for every recipient in this batch: the whole
    // recipient set fails closed and zero dispatchPush calls happen.
    const { deps, calls } = fakeDeps({ preferencesThrows: true });
    const result = await dispatchInternalPushCore(spendAlert(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'failed', reason: 'preference_read_failed' },
      { userId: 'user-b', outcome: 'failed', reason: 'preference_read_failed' },
    ]);
    expect(calls.dispatchPushInputs).toHaveLength(0);
  });

  it('dedups duplicate recipient ids in spend_alert to one call', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(
      spendAlert({ recipientUserIds: ['user-a', 'user-a', 'user-b'] }),
      deps
    );

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'delivered' },
      { userId: 'user-b', outcome: 'delivered' },
    ]);
    expect(calls.dispatchPushInputs.map(i => i.userId)).toEqual(['user-a', 'user-b']);
  });

  it('account_security dispatches one push keyed on the event with a schema-valid payload', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(accountSecurity(), deps);

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toEqual([
      {
        userId: 'user-a',
        presenceContext: null,
        idempotencyKey: 'account-security:passkey_added:event-digest',
        badge: null,
        push: {
          title: 'Passkey added to your account',
          body: 'From Chrome on macOS near Berlin, DE. Not you? Review your account security now.',
          i18nKey: 'accountSecurity:passkey_added:deviceAndLocation',
          i18nParams: { device: 'Chrome on macOS', location: 'Berlin, DE' },
          data: { type: 'account_security', event: 'passkey_added' },
          sound: 'default',
          priority: 'high',
        },
      },
    ]);
    expect(pushDataSchema.safeParse(calls.dispatchPushInputs[0]?.push.data).success).toBe(true);
  });

  it('account_security names only what the request carried', async () => {
    const { deps, calls } = fakeDeps();
    await dispatchInternalPushCore(
      accountSecurity({
        event: 'api_key_reset',
        origin: { actor: 'owner', device: null, location: null },
      }),
      deps
    );

    expect(calls.dispatchPushInputs[0]?.push).toMatchObject({
      title: 'API token reset',
      body: 'Not you? Review your account security now.',
      i18nKey: 'accountSecurity:api_key_reset:unknown',
      i18nParams: {},
    });
  });

  it('account_security names Kilo support, and nothing else, for a support action', async () => {
    const { deps, calls } = fakeDeps();
    await dispatchInternalPushCore(
      accountSecurity({ event: 'sign_in_reset_by_support', origin: { actor: 'support' } }),
      deps
    );

    expect(calls.dispatchPushInputs[0]?.push).toMatchObject({
      title: 'Sign-in reset by Kilo support',
      body: 'Done by Kilo support. If you did not ask for this, contact support.',
      i18nKey: 'accountSecurity:sign_in_reset_by_support:support',
      i18nParams: {},
      data: { type: 'account_security', event: 'sign_in_reset_by_support' },
    });
  });

  it('account_security cannot be turned off: it sends with every category off', async () => {
    const { deps, calls } = fakeDeps({
      preferences: {
        agentPushEnabled: false,
        agentAttentionEnabled: false,
        sessionStatusEnabled: false,
        balanceAlertsEnabled: false,
        spendAlertsEnabled: false,
        securityFindingsEnabled: false,
      },
    });
    const result = await dispatchInternalPushCore(accountSecurity(), deps);

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
  });

  it('account_security still sends when the preference read fails', async () => {
    const { deps, calls } = fakeDeps({ preferencesThrows: true });
    const result = await dispatchInternalPushCore(accountSecurity(), deps);

    expect(result.perRecipient).toEqual([{ userId: 'user-a', outcome: 'delivered' }]);
    expect(calls.dispatchPushInputs).toHaveLength(1);
    expect(calls.preferenceBatches).toHaveLength(0);
  });

  it('reads preferences once for the whole deduplicated recipient list', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(
      lowBalance({ recipientUserIds: ['user-a', 'user-a', 'user-b'] }),
      deps
    );

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'delivered' },
      { userId: 'user-b', outcome: 'delivered' },
    ]);
    expect(calls.preferenceBatches).toEqual([['user-a', 'user-b']]);
  });

  it('a batched preference-read throw fails every recipient with zero DO calls', async () => {
    const { deps, calls } = fakeDeps({ preferencesThrows: true });
    const result = await dispatchInternalPushCore(spendAlert(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'failed', reason: 'preference_read_failed' },
      { userId: 'user-b', outcome: 'failed', reason: 'preference_read_failed' },
    ]);
    expect(calls.preferenceBatches).toHaveLength(1);
    expect(calls.dispatchPushInputs).toHaveLength(0);
  });

  it('empty recipient list returns empty perRecipient without reading preferences', async () => {
    const { deps, calls } = fakeDeps();
    const result = await dispatchInternalPushCore(lowBalance({ recipientUserIds: [] }), deps);

    expect(result.perRecipient).toEqual([]);
    expect(calls.preferenceBatches).toHaveLength(0);
    expect(calls.dispatchPushInputs).toHaveLength(0);
  });
});

describe('rejected dispatch attribution', () => {
  it('warns once per rejected recipient while preserving mixed outcomes', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { deps } = fakeDeps({
      dispatchPush: async input => {
        if (input.userId === 'user-a') throw new TypeError('secret token user-a');
        if (input.userId === 'user-c') throw new Error('secret token user-c');
        return { kind: 'delivered', tokenCount: 1 };
      },
    });

    const result = await dispatchInternalPushCore(
      lowBalance({ recipientUserIds: ['user-a', 'user-b', 'user-c'] }),
      deps
    );

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'failed', reason: 'dispatch_rejected' },
      { userId: 'user-b', outcome: 'delivered' },
      { userId: 'user-c', outcome: 'failed', reason: 'dispatch_rejected' },
    ]);
    expect(warnSpy.mock.calls).toEqual([
      [
        'Internal dispatch push delivery rejected',
        {
          kind: 'low_balance',
          reason: 'dispatch_rejected',
          error: 'notifications_internal_dispatch_push_failed (TypeError)',
        },
      ],
      [
        'Internal dispatch push delivery rejected',
        {
          kind: 'low_balance',
          reason: 'dispatch_rejected',
          error: 'notifications_internal_dispatch_push_failed (Error)',
        },
      ],
    ]);
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('secret token');
    expect(serialized).not.toContain('user-a');
    expect(serialized).not.toContain('user-c');
    warnSpy.mockRestore();
  });

  it('warns for a rejected agent briefing including synchronous stub failure', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { deps } = fakeDeps();

    const result = await dispatchInternalPushCore(
      {
        kind: 'agent_briefing',
        userId: 'user-a',
        localDate: '2026-10-15',
        expiresAt: '2026-10-15T12:00:00.000Z',
      },
      {
        ...deps,
        getRecipientDOStub: () => {
          throw new Error('secret sync user-a');
        },
      }
    );

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'failed', reason: 'dispatch_rejected' },
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('Internal dispatch push delivery rejected', {
      kind: 'agent_briefing',
      reason: 'dispatch_rejected',
      error: 'notifications_internal_dispatch_push_failed (Error)',
    });
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('secret sync');
    expect(serialized).not.toContain('user-a');
    warnSpy.mockRestore();
  });

  it.each([
    {
      name: 'an RPC-wrapped allowlisted Durable Object diagnostic',
      rejection: new Error(
        'NotificationDiagnosticError: notifications_expo_send_failed (Error; expo_code=UNAUTHORIZED; status=401)'
      ),
      expectedError: 'notifications_expo_send_failed (Error; expo_code=UNAUTHORIZED; status=401)',
    },
    {
      name: 'an ordinary Error',
      rejection: new Error('secret token abc'),
      expectedError: 'notifications_internal_dispatch_push_failed (Error)',
    },
    {
      name: 'a TypeError',
      rejection: new TypeError('secret token abc'),
      expectedError: 'notifications_internal_dispatch_push_failed (TypeError)',
    },
    {
      name: 'a non-error rejection',
      rejection: 'secret token abc',
      expectedError: 'notifications_internal_dispatch_push_failed (non_error)',
    },
  ])('reduces $name to a bounded diagnostic', async ({ rejection, expectedError }) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { deps } = fakeDeps({
      dispatchPush: async () => {
        throw rejection;
      },
    });

    const result = await dispatchInternalPushCore(
      lowBalance({ recipientUserIds: ['user-a'] }),
      deps
    );

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'failed', reason: 'dispatch_rejected' },
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('Internal dispatch push delivery rejected', {
      kind: 'low_balance',
      reason: 'dispatch_rejected',
      error: expectedError,
    });
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('secret token abc');
    warnSpy.mockRestore();
  });

  it('does not warn for successful or preference-suppressed dispatches', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { deps } = fakeDeps({
      preferences: userId =>
        userId === 'user-a' ? { ...ALL_ON, balanceAlertsEnabled: false } : ALL_ON,
    });

    const result = await dispatchInternalPushCore(lowBalance(), deps);

    expect(result.perRecipient).toEqual([
      { userId: 'user-a', outcome: 'suppressed_preference' },
      { userId: 'user-b', outcome: 'delivered' },
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
