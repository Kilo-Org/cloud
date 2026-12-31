import {
  ExecutionCallbackPayloadSchema,
  MAX_CALLBACK_TEXT_LENGTH,
  parseTerminalCallbackStatus,
} from '@kilocode/worker-utils/cloud-agent-failure';

const basePayload = {
  sessionId: 'session-1',
  cloudAgentSessionId: 'agent-1',
  status: 'completed',
};

describe('bot session callback payload contract', () => {
  it('discards invalid or oversized optional evidence text', () => {
    const parsed = ExecutionCallbackPayloadSchema.parse({
      ...basePayload,
      lastAssistantMessageText: 7,
      recentActivity: 'x'.repeat(MAX_CALLBACK_TEXT_LENGTH + 1),
    });

    expect(parsed.lastAssistantMessageText).toBeUndefined();
    expect(parsed.recentActivity).toBeUndefined();
  });

  it('accepts activity at the exact character bound', () => {
    expect(
      ExecutionCallbackPayloadSchema.parse({
        ...basePayload,
        recentActivity: 'x'.repeat(MAX_CALLBACK_TEXT_LENGTH),
      }).recentActivity
    ).toHaveLength(MAX_CALLBACK_TEXT_LENGTH);
  });

  it('maps unknown statuses to failed for legacy callback consumers', () => {
    expect(parseTerminalCallbackStatus('completed')).toBe('completed');
    expect(parseTerminalCallbackStatus('interrupted')).toBe('interrupted');
    expect(parseTerminalCallbackStatus('running')).toBe('failed');
  });
});
