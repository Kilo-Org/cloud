import { describe, it, expect, vi } from 'vitest';
import type { AttentionSignal } from './dos/session-ingest-attention';
import {
  buildRemoteSessionAttentionPushBody,
  dispatchRemoteSessionAttentionSignal,
  isEligibleForRemoteSessionAttention,
} from './remote-session-notifications';

function completedSignal(
  messageExcerpt: string
): Extract<AttentionSignal, { messageExcerpt: string }> {
  return { signalId: 'msg-1', kind: 'completed' as const, messageExcerpt };
}

function needsInputSignal(
  attentionKind?: 'question' | 'permission'
): Extract<AttentionSignal, { messageExcerpt: string }> {
  return {
    signalId: 'status:question:123',
    kind: 'needs_input' as const,
    messageExcerpt: '',
    attentionKind,
  };
}

describe('isEligibleForRemoteSessionAttention', () => {
  it('is eligible for a root session', () => {
    expect(isEligibleForRemoteSessionAttention({ parentSessionId: null })).toBe(true);
  });

  it('is not eligible for a child session', () => {
    expect(isEligibleForRemoteSessionAttention({ parentSessionId: 'parent-1' })).toBe(false);
  });
});

describe('buildRemoteSessionAttentionPushBody', () => {
  it('uses the message excerpt for a completed signal', () => {
    expect(buildRemoteSessionAttentionPushBody(completedSignal('All done!'))).toBe('All done!');
  });

  it('falls back to a default body when the excerpt is empty', () => {
    expect(buildRemoteSessionAttentionPushBody(completedSignal(''))).toBe('Task completed');
  });

  it('uses a fixed body for needs-input signals', () => {
    expect(buildRemoteSessionAttentionPushBody(needsInputSignal())).toBe('Kilo needs your input.');
  });
});

describe('dispatchRemoteSessionAttentionSignal', () => {
  it('sends a push when the remote CLI session is active', async () => {
    const hasActiveCliSession = vi.fn(async () => true);
    const sendPush = vi.fn(async () => ({ dispatched: true }));
    const signal = completedSignal('Done');
    const outcome = await dispatchRemoteSessionAttentionSignal(
      { kiloUserId: 'usr_1', sessionId: 'ses_1', createdOnPlatform: null, signal },
      {
        hasActiveCliSession,
        sendPush,
        sendAgentSessionNotification: vi.fn(async () => ({ dispatched: true })),
      }
    );

    expect(outcome).toBe('sent');
    expect(hasActiveCliSession).toHaveBeenCalledOnce();
    expect(sendPush).toHaveBeenCalledWith({
      userId: 'usr_1',
      cliSessionId: 'ses_1',
      executionId: 'remote:msg-1',
      status: 'completed',
      category: 'status',
      body: 'Done',
      suppressIfViewingSession: true,
    });
  });

  it('tags a needs_input push with category "attention" and the question kind', async () => {
    const hasActiveCliSession = vi.fn(async () => true);
    const sendPush = vi.fn(async () => ({ dispatched: true }));
    const outcome = await dispatchRemoteSessionAttentionSignal(
      {
        kiloUserId: 'usr_1',
        sessionId: 'ses_1',
        createdOnPlatform: null,
        signal: needsInputSignal('question'),
      },
      {
        hasActiveCliSession,
        sendPush,
        sendAgentSessionNotification: vi.fn(async () => ({ dispatched: true })),
      }
    );

    expect(outcome).toBe('sent');
    expect(sendPush).toHaveBeenCalledWith({
      userId: 'usr_1',
      cliSessionId: 'ses_1',
      executionId: 'remote:status:question:123',
      status: 'completed',
      category: 'attention',
      attentionKind: 'question',
      body: 'Kilo needs your input.',
      suppressIfViewingSession: true,
    });
  });

  it('forwards the permission kind for a permission raise', async () => {
    const sendPush = vi.fn(async () => ({ dispatched: true }));
    const outcome = await dispatchRemoteSessionAttentionSignal(
      {
        kiloUserId: 'usr_1',
        sessionId: 'ses_1',
        createdOnPlatform: null,
        signal: needsInputSignal('permission'),
      },
      {
        hasActiveCliSession: vi.fn(async () => true),
        sendPush,
        sendAgentSessionNotification: vi.fn(async () => ({ dispatched: true })),
      }
    );

    expect(outcome).toBe('sent');
    expect(sendPush).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'attention',
        attentionKind: 'permission',
        body: 'Kilo needs your input.',
      })
    );
  });

  // Non-retryable unhappy: an old producer (or an unrecognized status) emits a needs_input
  // signal without a kind. The push must still dispatch, with the kind omitted so the app
  // falls back to its `unknown` action set rather than mislabelling the raise.
  it('dispatches a needs_input push with the kind omitted when the signal carries none', async () => {
    const sendPush = vi.fn(async () => ({ dispatched: true }));
    const outcome = await dispatchRemoteSessionAttentionSignal(
      {
        kiloUserId: 'usr_1',
        sessionId: 'ses_1',
        createdOnPlatform: null,
        signal: needsInputSignal(),
      },
      {
        hasActiveCliSession: vi.fn(async () => true),
        sendPush,
        sendAgentSessionNotification: vi.fn(async () => ({ dispatched: true })),
      }
    );

    expect(outcome).toBe('sent');
    expect(sendPush).toHaveBeenCalledOnce();
    const [payload] = sendPush.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(payload.category).toBe('attention');
    expect(payload.attentionKind).toBeUndefined();
  });

  it('suppresses pushes when no remote CLI session is active', async () => {
    const hasActiveCliSession = vi.fn(async () => false);
    const sendPush = vi.fn(async () => ({ dispatched: true }));
    const outcome = await dispatchRemoteSessionAttentionSignal(
      {
        kiloUserId: 'usr_1',
        sessionId: 'ses_1',
        createdOnPlatform: null,
        signal: completedSignal('Done'),
      },
      {
        hasActiveCliSession,
        sendPush,
        sendAgentSessionNotification: vi.fn(async () => ({ dispatched: true })),
      }
    );

    expect(outcome).toBe('suppressed');
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('suppresses cloud-agent-web completed signals before checking active CLI state', async () => {
    const hasActiveCliSession = vi.fn(async () => true);
    const sendPush = vi.fn(async () => ({ dispatched: true }));

    const outcome = await dispatchRemoteSessionAttentionSignal(
      {
        kiloUserId: 'usr_1',
        sessionId: 'ses_1',
        createdOnPlatform: 'cloud-agent-web',
        signal: completedSignal('Done'),
      },
      {
        hasActiveCliSession,
        sendPush,
        sendAgentSessionNotification: vi.fn(async () => ({ dispatched: true })),
      }
    );

    expect(outcome).toBe('suppressed');
    expect(hasActiveCliSession).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('still sends cloud-agent-web needs-input signals when the CLI is active', async () => {
    const hasActiveCliSession = vi.fn(async () => true);
    const sendPush = vi.fn(async () => ({ dispatched: true }));

    const outcome = await dispatchRemoteSessionAttentionSignal(
      {
        kiloUserId: 'usr_1',
        sessionId: 'ses_1',
        createdOnPlatform: 'cloud-agent-web',
        signal: needsInputSignal(),
      },
      {
        hasActiveCliSession,
        sendPush,
        sendAgentSessionNotification: vi.fn(async () => ({ dispatched: true })),
      }
    );

    expect(outcome).toBe('sent');
    expect(hasActiveCliSession).toHaveBeenCalledOnce();
    expect(sendPush).toHaveBeenCalledOnce();
  });

  it('returns suppressed when the notifications service declines a legacy push', async () => {
    const outcome = await dispatchRemoteSessionAttentionSignal(
      {
        kiloUserId: 'usr_1',
        sessionId: 'ses_1',
        createdOnPlatform: 'unknown',
        signal: completedSignal('Done'),
      },
      {
        hasActiveCliSession: vi.fn(async () => true),
        sendPush: vi.fn(async () => ({ dispatched: false, reason: 'missing_session' }) as const),
        sendAgentSessionNotification: vi.fn(async () => ({ dispatched: true })),
      }
    );

    expect(outcome).toBe('suppressed');
  });
});
