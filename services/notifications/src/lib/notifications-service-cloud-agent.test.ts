import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  NEEDS_INPUT_ATTENTION_KINDS,
  pushDataSchema,
  sendCloudAgentSessionNotificationInputSchema,
  sendSessionReadyNotificationInputSchema,
  type DispatchPushInput,
  type DispatchPushOutcome,
} from '@kilocode/notifications';

import {
  dispatchCloudAgentSessionPush,
  dispatchSessionReadyPush,
  raiseIdForWaitingRow,
  type DispatchCloudAgentSessionPushDeps,
  type UserNotificationPreferences,
} from './cloud-agent-session-push';

type SessionRecord = {
  title: string | null;
  organizationId: string | null;
  prUrl: string | null;
  status?: string | null;
  statusUpdatedAt?: string | Date | null;
};

const ALL_ON: UserNotificationPreferences = {
  agentPushEnabled: true,
  agentAttentionEnabled: true,
  sessionStatusEnabled: true,
  balanceAlertsEnabled: true,
  spendAlertsEnabled: true,
  securityFindingsEnabled: true,
};

const mockDispatchPush = vi.fn(async (_input: DispatchPushInput): Promise<DispatchPushOutcome> => ({
  kind: 'delivered',
  tokenCount: 1,
}));

function createDeps(
  options: {
    session?: Partial<SessionRecord> | null;
    hasOrganizationAccess?: boolean;
    preferences?: UserNotificationPreferences | null;
    preferencesThrow?: boolean;
  } = {}
): DispatchCloudAgentSessionPushDeps {
  const session: SessionRecord | null =
    options.session === undefined
      ? { title: 'Resolved title', organizationId: null, prUrl: null }
      : options.session === null
        ? null
        : { title: null, organizationId: null, prUrl: null, ...options.session };

  return {
    getSession: vi.fn(async () => session),
    hasOrganizationAccess: vi.fn(async () => options.hasOrganizationAccess ?? true),
    readPreferences: options.preferencesThrow
      ? vi.fn(async () => {
          throw new Error('preference read failed');
        })
      : vi.fn(async () => (options.preferences === undefined ? ALL_ON : options.preferences)),
    dispatchPush: mockDispatchPush,
  };
}

describe('dispatchCloudAgentSessionPush', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDispatchPush.mockResolvedValue({ kind: 'delivered', tokenCount: 1 });
  });

  it('dispatches the push through the recipient notification channel', async () => {
    const deps = createDeps();

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_1',
        status: 'completed',
        body: 'Finished',
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        presenceContext: null,
        idempotencyKey: 'cloud-agent:ses_1:exec_1',
        badge: null,
        push: expect.objectContaining({
          title: 'Resolved title',
          body: 'Finished',
          data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'status' },
        }),
      })
    );
    expect(deps.hasOrganizationAccess).not.toHaveBeenCalled();
  });

  it('passes the CLI session presence context when requested', async () => {
    const deps = createDeps();

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_1',
        status: 'completed',
        body: 'Finished',
        suppressIfViewingSession: true,
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({ presenceContext: '/presence/cli-session/ses_1' })
    );
  });

  it('does not pass a presence context when suppression is explicitly disabled', async () => {
    const deps = createDeps();

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_1',
        status: 'completed',
        body: 'Finished',
        suppressIfViewingSession: false,
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({ presenceContext: null })
    );
  });

  it('keeps follow-up executions in one session idempotent independently', async () => {
    const deps = createDeps();

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_1',
        status: 'completed',
        body: 'First completion',
      },
      deps
    );
    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_2',
        status: 'completed',
        body: 'Second completion',
      },
      deps
    );

    expect(mockDispatchPush).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ idempotencyKey: 'cloud-agent:ses_1:exec_1' })
    );
    expect(mockDispatchPush).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ idempotencyKey: 'cloud-agent:ses_1:exec_2' })
    );
  });

  it('reports dispatch failures from the recipient notification channel', async () => {
    const deps = createDeps();
    mockDispatchPush.mockResolvedValue({ kind: 'failed', error: 'Expo unavailable' });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_failed',
        status: 'completed',
        body: 'Finished',
      },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'dispatch_failed' });
  });

  it('returns missing_session without dispatching when the session row is absent', async () => {
    const deps = createDeps({ session: null });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_missing',
        executionId: 'exec_missing',
        status: 'completed',
        body: 'Finished',
      },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'missing_session' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
  });

  it('does not send organization session output after membership is revoked', async () => {
    const deps = createDeps({
      session: { title: 'Private organization session', organizationId: 'org-1' },
      hasOrganizationAccess: false,
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'former-member',
        cliSessionId: 'ses_org',
        executionId: 'exec_org',
        status: 'completed',
        body: 'Private result',
      },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'missing_session' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
    expect(deps.hasOrganizationAccess).toHaveBeenCalledWith('former-member', 'org-1');
  });

  it('sends organization session output while membership is current', async () => {
    const deps = createDeps({
      session: { title: 'Organization session', organizationId: 'org-1' },
      hasOrganizationAccess: true,
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'member',
        cliSessionId: 'ses_org',
        executionId: 'exec_org',
        status: 'completed',
        body: 'Permitted result',
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledOnce();
    expect(deps.hasOrganizationAccess).toHaveBeenCalledWith('member', 'org-1');
  });

  it('rejects invalid params before reading session data', async () => {
    const deps = createDeps();

    await expect(
      dispatchCloudAgentSessionPush(
        {
          userId: '',
          cliSessionId: 'ses_1',
          executionId: 'exec_invalid',
          status: 'completed',
          body: 'Finished',
        },
        deps
      )
    ).rejects.toThrow();
    expect(deps.getSession).not.toHaveBeenCalled();
  });

  it('composes the push title from the session title for an attention dispatch', async () => {
    const deps = createDeps({
      session: { title: 'Refactor auth module', organizationId: null },
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'attention:req_1',
        status: 'completed',
        body: 'Kilo needs your input.',
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({
          title: 'Refactor auth module',
          body: 'Kilo needs your input.',
        }),
      })
    );
  });

  it('falls back to the fixed title when the session title is null', async () => {
    const deps = createDeps({ session: { title: null, organizationId: null } });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_null',
        status: 'completed',
        body: 'Finished',
      },
      deps
    );

    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({ push: expect.objectContaining({ title: 'Agent session' }) })
    );
  });

  it('falls back to the fixed title when the session title is only whitespace', async () => {
    const deps = createDeps({ session: { title: '   \n  \t', organizationId: null } });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_ws',
        status: 'completed',
        body: 'Finished',
      },
      deps
    );

    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({ push: expect.objectContaining({ title: 'Agent session' }) })
    );
  });

  it('truncates a long session title to at most 80 code points ending in ellipsis', async () => {
    // Mix ASCII with a surrogate-pair emoji to exercise the codepoint-safe path.
    const longTitle = 'x'.repeat(70) + ' 🦊 '.repeat(5) + ' tail';
    const deps = createDeps({ session: { title: longTitle, organizationId: null } });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_long',
        status: 'completed',
        body: 'Finished',
      },
      deps
    );

    const calls = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    const pushedTitle = calls.push.title;
    expect(pushedTitle.endsWith('...')).toBe(true);
    expect(pushedTitle.includes('\n')).toBe(false);
    expect(Array.from(pushedTitle).length).toBeLessThanOrEqual(80);
    // No lone surrogate: if the truncation keeps the emoji, it must remain intact;
    // otherwise the truncation point must be on an ASCII/space boundary.
    if (pushedTitle.includes('🦊')) {
      // Surviving emoji must be the full code point sequence, not a lone surrogate.
      expect(pushedTitle.includes('\uD83E')).toBe(true);
    }
  });

  it('truncates surrogate-pair emoji by code points, not UTF-16 code units', async () => {
    const emojiTitle = '🦊'.repeat(85);
    const expected = '🦊'.repeat(77) + '...';
    const deps = createDeps({ session: { title: emojiTitle, organizationId: null } });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_emoji_surrogate',
        status: 'completed',
        body: 'Finished',
      },
      deps
    );

    const calls = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    const pushedTitle = calls.push.title;
    expect(pushedTitle).toBe(expected);
    expect(Array.from(pushedTitle).length).toBe(80);
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(pushedTitle)
    ).toBe(false);
  });

  it('collapses whitespace runs (including newlines/tabs) into single spaces', async () => {
    const deps = createDeps({
      session: { title: 'Refactor\n\nthe\t auth  module', organizationId: null },
    });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_ws',
        status: 'completed',
        body: 'Finished',
      },
      deps
    );

    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({ title: 'Refactor the auth module' }),
      })
    );
  });
});

describe('dispatchSessionReadyPush', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDispatchPush.mockResolvedValue({ kind: 'delivered', tokenCount: 1 });
  });

  it('dispatches fixed copy with app presence suppression and per-session idempotency', async () => {
    const deps = createDeps({ session: { title: null, organizationId: null } });

    const result = await dispatchSessionReadyPush(
      { userId: 'user-1', cliSessionId: 'ses_1' },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        presenceContext: '/presence/app',
        idempotencyKey: 'cloud-agent:ses_1:session-ready',
        badge: null,
        push: expect.objectContaining({
          title: 'Kilo session ready',
          body: 'Your Kilo session is ready to control from your phone',
          data: {
            type: 'cloud_agent_session',
            cliSessionId: 'ses_1',
            category: 'status',
          },
        }),
      })
    );
  });

  it('returns missing_session without dispatching when the session row is absent', async () => {
    const deps = createDeps({ session: null });

    const result = await dispatchSessionReadyPush(
      { userId: 'user-1', cliSessionId: 'ses_missing' },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'missing_session' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
  });

  it('does not send for organization sessions the user cannot access', async () => {
    const deps = createDeps({
      session: { title: null, organizationId: 'org-1' },
      hasOrganizationAccess: false,
    });

    const result = await dispatchSessionReadyPush(
      { userId: 'former-member', cliSessionId: 'ses_org' },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'missing_session' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
  });

  it('reports dispatch failures from the recipient notification channel', async () => {
    const deps = createDeps();
    mockDispatchPush.mockResolvedValue({ kind: 'failed', error: 'Expo unavailable' });

    const result = await dispatchSessionReadyPush(
      { userId: 'user-1', cliSessionId: 'ses_1' },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'dispatch_failed' });
  });

  it('prefers the heartbeat hint title over the DB title when both are present', async () => {
    const deps = createDeps({
      session: { title: 'DB title', organizationId: null },
    });

    const result = await dispatchSessionReadyPush(
      { userId: 'user-1', cliSessionId: 'ses_1', title: 'Heartbeat title' },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({
          title: 'Heartbeat title',
          body: 'Your Kilo session is ready to control from your phone',
        }),
      })
    );
  });

  it('uses the DB title when no heartbeat hint is provided', async () => {
    const deps = createDeps({
      session: { title: 'DB title', organizationId: null },
    });

    await dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps);

    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({
          title: 'DB title',
          body: 'Your Kilo session is ready to control from your phone',
        }),
      })
    );
  });

  it('falls back to the fixed copy when no hint and no DB title are present', async () => {
    const deps = createDeps({ session: { title: null, organizationId: null } });

    await dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps);

    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({
          title: 'Kilo session ready',
          body: 'Your Kilo session is ready to control from your phone',
        }),
      })
    );
  });
});

describe('preference read overlap and rejection safety', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDispatchPush.mockResolvedValue({ kind: 'delivered', tokenCount: 1 });
  });

  it('starts the preference read before the session lookup settles', async () => {
    let resolveSession!: (session: SessionRecord | null) => void;
    let sessionSettled = false;
    let prefsCalledWhileSessionPending = false;
    const deps: DispatchCloudAgentSessionPushDeps = {
      getSession: vi.fn(
        () =>
          new Promise<SessionRecord | null>(resolve => {
            resolveSession = value => {
              sessionSettled = true;
              resolve(value);
            };
          })
      ),
      hasOrganizationAccess: vi.fn(async () => true),
      readPreferences: vi.fn(async () => {
        prefsCalledWhileSessionPending = !sessionSettled;
        return ALL_ON;
      }),
      dispatchPush: mockDispatchPush,
    };

    const pending = dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps);

    await Promise.resolve();
    expect(deps.getSession).toHaveBeenCalledWith('user-1', 'ses_1');
    expect(deps.readPreferences).toHaveBeenCalledWith('user-1');
    expect(prefsCalledWhileSessionPending).toBe(true);

    resolveSession({ title: 'Resolved title', organizationId: null, prUrl: null });
    await expect(pending).resolves.toEqual({ dispatched: true });
  });

  it('does not leak an unhandled rejection when preferences fail before a missing session returns', async () => {
    const deps = createDeps({ session: null, preferencesThrow: true });

    await expect(
      dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps)
    ).resolves.toEqual({ dispatched: false, reason: 'missing_session' });
    await Promise.resolve();
    await Promise.resolve();
  });

  it('does not leak an unhandled rejection when preferences fail before organization access returns false', async () => {
    const deps = createDeps({
      session: { organizationId: 'org-1' },
      hasOrganizationAccess: false,
      preferencesThrow: true,
    });

    await expect(
      dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps)
    ).resolves.toEqual({ dispatched: false, reason: 'missing_session' });
    await Promise.resolve();
    await Promise.resolve();
  });

  it('propagates a session lookup failure without leaking a preference rejection', async () => {
    const deps = createDeps({ preferencesThrow: true });
    deps.getSession = vi.fn(async () => {
      throw new Error('session lookup failed');
    });

    await expect(
      dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps)
    ).rejects.toThrow('session lookup failed');
    await Promise.resolve();
    await Promise.resolve();
  });

  it('fails closed with dispatch_failed when preferences reject after a valid session', async () => {
    const deps = createDeps({ preferencesThrow: true });

    await expect(
      dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps)
    ).resolves.toEqual({ dispatched: false, reason: 'dispatch_failed' });
  });
});

describe('preference read failure diagnostics', () => {
  const EVENT = 'cloud_agent_session_push_preference_lookup_failed';
  const EXPECTED_WARNING = {
    event: EVENT,
    stage: 'preference_lookup',
    errorClass: 'Error',
    error: 'notifications_preference_lookup_failed (Error)',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockDispatchPush.mockResolvedValue({ kind: 'delivered', tokenCount: 1 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function captureWarnings() {
    return vi.spyOn(console, 'warn').mockImplementation(() => {});
  }

  async function expectSingleBoundedWarning(
    warnSpy: ReturnType<typeof captureWarnings>
  ): Promise<void> {
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(EVENT, EXPECTED_WARNING);
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('preference read failed');
    expect(serialized).not.toContain('user-1');
    expect(serialized).not.toContain('ses_1');
    expect(serialized).not.toContain('org-1');
  }

  it('emits one warning and fails closed for a valid session', async () => {
    const warnSpy = captureWarnings();
    const deps = createDeps({ preferencesThrow: true });

    await expect(
      dispatchCloudAgentSessionPush(
        {
          userId: 'user-1',
          cliSessionId: 'ses_1',
          executionId: 'exec_1',
          status: 'completed',
          body: 'Done',
        },
        deps
      )
    ).resolves.toEqual({ dispatched: false, reason: 'dispatch_failed' });
    await expectSingleBoundedWarning(warnSpy);
  });

  it('emits one warning when returning missing_session for an absent session', async () => {
    const warnSpy = captureWarnings();
    const deps = createDeps({ session: null, preferencesThrow: true });

    await expect(
      dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps)
    ).resolves.toEqual({ dispatched: false, reason: 'missing_session' });
    await expectSingleBoundedWarning(warnSpy);
  });

  it('emits one warning when returning missing_session for denied organization access', async () => {
    const warnSpy = captureWarnings();
    const deps = createDeps({
      session: { organizationId: 'org-1' },
      hasOrganizationAccess: false,
      preferencesThrow: true,
    });

    await expect(
      dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps)
    ).resolves.toEqual({ dispatched: false, reason: 'missing_session' });
    await expectSingleBoundedWarning(warnSpy);
  });

  it('emits one warning when the session lookup rejects', async () => {
    const warnSpy = captureWarnings();
    const deps = createDeps({ preferencesThrow: true });
    deps.getSession = vi.fn(async () => {
      throw new Error('session lookup failed');
    });

    await expect(
      dispatchSessionReadyPush({ userId: 'user-1', cliSessionId: 'ses_1' }, deps)
    ).rejects.toThrow('session lookup failed');
    await expectSingleBoundedWarning(warnSpy);
  });
});

describe('dispatchCloudAgentSessionPush per-category enforcement', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDispatchPush.mockResolvedValue({ kind: 'delivered', tokenCount: 1 });
  });

  it('sends an attention dispatch when agentAttentionEnabled is true and tags pushData with category "attention"', async () => {
    const deps = createDeps({
      preferences: { ...ALL_ON, agentAttentionEnabled: true, sessionStatusEnabled: false },
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_attn',
        status: 'completed',
        body: 'Needs input',
        category: 'attention',
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({
          data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'attention' },
        }),
      })
    );
  });

  it('suppresses an attention dispatch with reason "suppressed_preference" when agentAttentionEnabled is false', async () => {
    const deps = createDeps({
      preferences: { ...ALL_ON, agentAttentionEnabled: false, sessionStatusEnabled: true },
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_attn_off',
        status: 'completed',
        body: 'Needs input',
        category: 'attention',
      },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'suppressed_preference' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
  });

  it('sends a status dispatch when sessionStatusEnabled is true and tags pushData with category "status"', async () => {
    const deps = createDeps({
      preferences: { ...ALL_ON, sessionStatusEnabled: true, agentAttentionEnabled: false },
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_status',
        status: 'completed',
        body: 'Done',
        category: 'status',
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({
          data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'status' },
        }),
      })
    );
  });

  it('suppresses a status dispatch with reason "suppressed_preference" when sessionStatusEnabled is false', async () => {
    const deps = createDeps({
      preferences: { ...ALL_ON, sessionStatusEnabled: false, agentAttentionEnabled: true },
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_status_off',
        status: 'completed',
        body: 'Done',
        category: 'status',
      },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'suppressed_preference' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
  });

  it('treats absent category as "status" and gates on sessionStatusEnabled (rolling-deploy default)', async () => {
    const deps = createDeps({
      preferences: { ...ALL_ON, sessionStatusEnabled: false, agentAttentionEnabled: true },
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_absent_cat',
        status: 'completed',
        body: 'Done',
      },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'suppressed_preference' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
  });

  it('treats a null preference row as default-on and tags pushData with category "status"', async () => {
    const deps = createDeps({ preferences: null });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_null_row',
        status: 'completed',
        body: 'Done',
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({
          data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'status' },
        }),
      })
    );
  });

  it('fails closed with reason "dispatch_failed" when the preference read throws', async () => {
    const deps = createDeps({ preferencesThrow: true });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_throw',
        status: 'completed',
        body: 'Done',
        category: 'attention',
      },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'dispatch_failed' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
  });
});

describe('dispatchSessionReadyPush per-category enforcement', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDispatchPush.mockResolvedValue({ kind: 'delivered', tokenCount: 1 });
  });

  it('sends when sessionStatusEnabled is true and tags pushData with category "status"', async () => {
    const deps = createDeps({
      preferences: { ...ALL_ON, sessionStatusEnabled: true, agentAttentionEnabled: false },
    });

    const result = await dispatchSessionReadyPush(
      { userId: 'user-1', cliSessionId: 'ses_1' },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({
          data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'status' },
        }),
      })
    );
  });

  it('suppresses with reason "suppressed_preference" when sessionStatusEnabled is false (independent of agentAttentionEnabled)', async () => {
    const deps = createDeps({
      preferences: { ...ALL_ON, sessionStatusEnabled: false, agentAttentionEnabled: true },
    });

    const result = await dispatchSessionReadyPush(
      { userId: 'user-1', cliSessionId: 'ses_1' },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'suppressed_preference' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
  });

  it('fails closed with reason "dispatch_failed" when the preference read throws', async () => {
    const deps = createDeps({ preferencesThrow: true });

    const result = await dispatchSessionReadyPush(
      { userId: 'user-1', cliSessionId: 'ses_1' },
      deps
    );

    expect(result).toEqual({ dispatched: false, reason: 'dispatch_failed' });
    expect(mockDispatchPush).not.toHaveBeenCalled();
  });
});

describe('attention raise detail on push data', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDispatchPush.mockResolvedValue({ kind: 'delivered', tokenCount: 1 });
  });

  it('carries attentionKind and the session PR url on an attention push with a PR', async () => {
    const deps = createDeps({
      session: {
        title: 'Refactor auth module',
        prUrl: 'https://github.com/kilo/kilocode/pull/42',
      },
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'attention:req_1',
        status: 'completed',
        body: 'Kilo needs your input.',
        category: 'attention',
        attentionKind: 'permission',
        suppressIfViewingSession: true,
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    expect(mockDispatchPush).toHaveBeenCalledWith(
      expect.objectContaining({
        push: expect.objectContaining({
          data: {
            type: 'cloud_agent_session',
            cliSessionId: 'ses_1',
            category: 'attention',
            attentionKind: 'permission',
            prUrl: 'https://github.com/kilo/kilocode/pull/42',
          },
        }),
      })
    );
  });

  it('omits prUrl on an attention push when the session has none', async () => {
    const deps = createDeps({ session: { title: 'Refactor auth module', prUrl: null } });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'attention:req_2',
        status: 'completed',
        body: 'Kilo needs your input.',
        category: 'attention',
        attentionKind: 'question',
      },
      deps
    );

    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(call.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_1',
      category: 'attention',
      attentionKind: 'question',
    });
  });

  it('omits an empty session PR url so the payload still parses on the device', async () => {
    const deps = createDeps({ session: { title: 'Refactor auth module', prUrl: '' } });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'attention:req_3',
        status: 'completed',
        body: 'Kilo needs your input.',
        category: 'attention',
        attentionKind: 'permission',
      },
      deps
    );

    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(call.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_1',
      category: 'attention',
      attentionKind: 'permission',
    });
    expect(pushDataSchema.safeParse(call.push.data).success).toBe(true);
  });

  it('sends an attention push from an old producer with no attentionKind key and no throw', async () => {
    const deps = createDeps({ session: { prUrl: null } });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'attention:req_3',
        status: 'completed',
        body: 'Kilo needs your input.',
        category: 'attention',
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(call.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_1',
      category: 'attention',
    });
  });

  it('keeps raise detail off a status push even when the session has a PR', async () => {
    const deps = createDeps({
      session: {
        title: 'Refactor auth module',
        prUrl: 'https://github.com/kilo/kilocode/pull/42',
      },
    });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_status_pr',
        status: 'completed',
        body: 'Done',
        category: 'status',
        attentionKind: 'permission',
      },
      deps
    );

    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(call.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_1',
      category: 'status',
    });
  });
});

describe('raiseIdForWaitingRow canonical waiting-status vocabulary', () => {
  it('derives a raise id for every canonical needs-input attention kind', () => {
    for (const kind of NEEDS_INPUT_ATTENTION_KINDS) {
      expect(
        raiseIdForWaitingRow({
          status: kind,
          statusUpdatedAt: '2026-09-18 21:00:00+00',
        })
      ).toBe('2026-09-18T21:00:00.000Z');
    }
  });

  it('returns null for statuses outside the canonical attention kinds', () => {
    expect(raiseIdForWaitingRow({ status: 'idle', statusUpdatedAt: new Date() })).toBeNull();
    expect(raiseIdForWaitingRow({ status: 'busy', statusUpdatedAt: new Date() })).toBeNull();
    expect(raiseIdForWaitingRow({ status: null, statusUpdatedAt: new Date() })).toBeNull();
  });
});

describe('raise identity on push data', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDispatchPush.mockResolvedValue({ kind: 'delivered', tokenCount: 1 });
  });

  it('names the waiting raise on an attention push so the app answers that raise', async () => {
    const deps = createDeps({
      session: { status: 'permission', statusUpdatedAt: '2026-09-18 21:00:00+00' },
    });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'attention:raise',
        status: 'completed',
        body: 'Kilo needs your input.',
        category: 'attention',
        attentionKind: 'permission',
      },
      deps
    );

    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(call.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_1',
      category: 'attention',
      attentionKind: 'permission',
      raiseId: '2026-09-18T21:00:00.000Z',
    });
    expect(pushDataSchema.safeParse(call.push.data).success).toBe(true);
  });

  it('omits the raise identity on a status push and on a session that is not waiting', async () => {
    const waitingDeps = createDeps({
      session: { status: 'permission', statusUpdatedAt: '2026-09-18 21:00:00+00' },
    });
    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'exec_status_raise',
        status: 'completed',
        body: 'Done',
        category: 'status',
      },
      waitingDeps
    );
    const statusCall = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(statusCall.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_1',
      category: 'status',
    });

    mockDispatchPush.mockClear();
    const idleDeps = createDeps({
      session: { status: 'idle', statusUpdatedAt: '2026-09-18 21:00:00+00' },
    });
    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'attention:idle',
        status: 'completed',
        body: 'Kilo needs your input.',
        category: 'attention',
        attentionKind: 'question',
      },
      idleDeps
    );
    const idleCall = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(idleCall.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_1',
      category: 'attention',
      attentionKind: 'question',
    });
  });

  it('omits the raise identity when a waiting row carries no status time', async () => {
    const deps = createDeps({ session: { status: 'question', statusUpdatedAt: null } });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_1',
        executionId: 'attention:no_time',
        status: 'completed',
        body: 'Kilo needs your input.',
        category: 'attention',
        attentionKind: 'question',
      },
      deps
    );

    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(Object.keys(call.push.data)).not.toContain('raiseId');
  });
});

describe('session organization on push data', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDispatchPush.mockResolvedValue({ kind: 'delivered', tokenCount: 1 });
  });

  it('carries organizationId on an attention push for an organization session', async () => {
    const deps = createDeps({
      session: { title: 'Organization session', organizationId: 'org-1' },
    });

    const result = await dispatchCloudAgentSessionPush(
      {
        userId: 'member',
        cliSessionId: 'ses_org',
        executionId: 'attention:req_org',
        status: 'completed',
        body: 'Kilo needs your input.',
        category: 'attention',
        attentionKind: 'question',
      },
      deps
    );

    expect(result).toEqual({ dispatched: true });
    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(call.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_org',
      category: 'attention',
      attentionKind: 'question',
      organizationId: 'org-1',
    });
  });

  it('carries organizationId on a status push for an organization session', async () => {
    const deps = createDeps({
      session: { title: 'Organization session', organizationId: 'org-1' },
    });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'member',
        cliSessionId: 'ses_org',
        executionId: 'exec_org_status',
        status: 'completed',
        body: 'Done',
        category: 'status',
      },
      deps
    );

    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(call.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_org',
      category: 'status',
      organizationId: 'org-1',
    });
  });

  it('omits organizationId on an attention push for a personal session', async () => {
    const deps = createDeps({ session: { title: 'Personal session', organizationId: null } });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_personal',
        executionId: 'attention:req_personal',
        status: 'completed',
        body: 'Kilo needs your input.',
        category: 'attention',
        attentionKind: 'permission',
      },
      deps
    );

    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(call.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_personal',
      category: 'attention',
      attentionKind: 'permission',
    });
    expect(Object.keys(call.push.data)).not.toContain('organizationId');
  });

  it('omits organizationId on a status push for a personal session', async () => {
    const deps = createDeps({ session: { title: 'Personal session', organizationId: null } });

    await dispatchCloudAgentSessionPush(
      {
        userId: 'user-1',
        cliSessionId: 'ses_personal',
        executionId: 'exec_personal_status',
        status: 'completed',
        body: 'Done',
        category: 'status',
      },
      deps
    );

    const call = mockDispatchPush.mock.calls[0]?.[0] as DispatchPushInput;
    expect(call.push.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_personal',
      category: 'status',
    });
    expect(Object.keys(call.push.data)).not.toContain('organizationId');
  });
});

describe('sendCloudAgentSessionNotificationInputSchema', () => {
  it('accepts suppressIfViewingSession and strips unrelated fields', () => {
    const parsed = sendCloudAgentSessionNotificationInputSchema.parse({
      userId: 'user-1',
      cliSessionId: 'ses_1',
      executionId: 'exec_1',
      status: 'completed',
      body: 'Finished',
      suppressIfViewingSession: true,
      extra: 'stripped',
    });

    expect(parsed).toEqual({
      userId: 'user-1',
      cliSessionId: 'ses_1',
      executionId: 'exec_1',
      status: 'completed',
      body: 'Finished',
      suppressIfViewingSession: true,
    });
  });
});

describe('sendSessionReadyNotificationInputSchema', () => {
  it('accepts input without title and strips unknown keys', () => {
    const parsed = sendSessionReadyNotificationInputSchema.parse({
      userId: 'user-1',
      cliSessionId: 'ses_1',
      extra: 'stripped',
    });

    expect(parsed).toEqual({
      userId: 'user-1',
      cliSessionId: 'ses_1',
    });
  });

  it('accepts input with a title', () => {
    const parsed = sendSessionReadyNotificationInputSchema.parse({
      userId: 'user-1',
      cliSessionId: 'ses_1',
      title: 'Heartbeat title',
      extra: 'stripped',
    });

    expect(parsed).toEqual({
      userId: 'user-1',
      cliSessionId: 'ses_1',
      title: 'Heartbeat title',
    });
  });
});
