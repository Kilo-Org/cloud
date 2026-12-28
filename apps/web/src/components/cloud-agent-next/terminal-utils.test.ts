import {
  classifyTerminalCreateError,
  classifyTerminalSocketClose,
  getTerminalReconnectDelayMs,
  isPtyControlFrame,
  resolveCloudAgentTerminalWsUrl,
} from './terminal-utils';

describe('resolveCloudAgentTerminalWsUrl', () => {
  it('resolves relative terminal paths against the WebSocket base URL', () => {
    expect(
      resolveCloudAgentTerminalWsUrl(
        '/terminal?cloudAgentSessionId=agent_1&ptyId=pty_1',
        'https://cloud-agent.example.com'
      )
    ).toBe('wss://cloud-agent.example.com/terminal?cloudAgentSessionId=agent_1&ptyId=pty_1');
  });

  it('upgrades absolute HTTP URLs to WebSocket URLs', () => {
    expect(resolveCloudAgentTerminalWsUrl('http://worker.example.com/terminal', '')).toBe(
      'ws://worker.example.com/terminal'
    );
  });
});

describe('isPtyControlFrame', () => {
  it('filters NUL-prefixed binary control frames', () => {
    expect(isPtyControlFrame(new Uint8Array([0x00, 0x7b, 0x7d]).buffer)).toBe(true);
  });

  it('filters JSON cursor control frames', () => {
    expect(isPtyControlFrame('{"cursor":12}')).toBe(true);
  });

  it('keeps normal terminal output', () => {
    expect(isPtyControlFrame('echo {"ok":true}')).toBe(false);
    expect(isPtyControlFrame('{"ok":true}')).toBe(false);
    expect(isPtyControlFrame('{"scripts":{"test":"jest"}}\r\n')).toBe(false);
  });
});

describe('getTerminalReconnectDelayMs', () => {
  it('backs off and caps retries so the terminal can keep waiting for the wrapper', () => {
    expect(getTerminalReconnectDelayMs(0)).toBe(1_000);
    expect(getTerminalReconnectDelayMs(1)).toBe(2_000);
    expect(getTerminalReconnectDelayMs(2)).toBe(4_000);
    expect(getTerminalReconnectDelayMs(3)).toBe(5_000);
    expect(getTerminalReconnectDelayMs(20)).toBe(5_000);
  });
});

describe('classifyTerminalCreateError', () => {
  it('stops retrying while the sandbox is asleep', () => {
    expect(
      classifyTerminalCreateError({
        data: { code: 'PRECONDITION_FAILED' },
        message: 'The sandbox is sleeping. Send a message to resume.',
      })
    ).toEqual({
      kind: 'sleeping',
      statusText: 'The sandbox is sleeping. Send a message to resume.',
    });
  });

  it('retries wrapper and workspace availability failures', () => {
    expect(
      classifyTerminalCreateError({
        data: {
          code: 'SERVICE_UNAVAILABLE',
          error: 'TERMINAL_UNAVAILABLE',
          retryable: true,
        },
        message: 'Wrapper disconnected',
      })
    ).toEqual({ kind: 'retry', statusText: 'Waiting for terminal' });
    expect(
      classifyTerminalCreateError({
        data: { code: 'SERVICE_UNAVAILABLE' },
        message: 'Terminal is unavailable because the session wrapper is not healthy',
      })
    ).toEqual({ kind: 'retry', statusText: 'Waiting for terminal' });

    expect(
      classifyTerminalCreateError({
        data: { code: 'PRECONDITION_FAILED' },
        message: 'Terminal is only available after the workspace is prepared',
      })
    ).toEqual({ kind: 'retry', statusText: 'Waiting for workspace' });

    expect(
      classifyTerminalCreateError({
        data: { code: 'SERVICE_UNAVAILABLE' },
        message: 'Wrapper disconnected',
      })
    ).toEqual({ kind: 'retry', statusText: 'Waiting for terminal' });
  });

  it('surfaces a real terminal RPC failure instead of retrying it', () => {
    expect(
      classifyTerminalCreateError({
        data: { code: 'SERVICE_UNAVAILABLE' },
        message: 'PTY allocation failed',
      })
    ).toEqual({ kind: 'final-error', statusText: 'PTY allocation failed' });
  });

  it('retries transport failures that carry no server code', () => {
    expect(classifyTerminalCreateError(new Error('Failed to fetch'))).toEqual({
      kind: 'retry',
      statusText: 'Waiting for terminal',
    });
  });

  it('classifies typed terminal failure codes independently of message wording', () => {
    expect(
      classifyTerminalCreateError({
        data: {
          code: 'PRECONDITION_FAILED',
          error: 'TERMINAL_WORKSPACE_NOT_READY',
          retryable: true,
          clientError: {
            code: 'TERMINAL_WORKSPACE_NOT_READY',
            message: 'Terminal unavailable until the workspace is prepared',
            retryable: true,
          },
        },
        message: 'Terminal unavailable until the workspace is prepared',
      })
    ).toEqual({ kind: 'retry', statusText: 'Waiting for workspace' });

    expect(
      classifyTerminalCreateError({
        data: {
          code: 'PRECONDITION_FAILED',
          error: 'TERMINAL_SANDBOX_SLEEPING',
          retryable: false,
        },
        message: 'The sandbox is sleeping. Send a message to resume.',
      })
    ).toEqual({
      kind: 'sleeping',
      statusText: 'The sandbox is sleeping. Send a message to resume.',
    });
  });

  it('stops retrying legacy permanent codes even with retryable message wording', () => {
    expect(
      classifyTerminalCreateError({
        data: { code: 'FORBIDDEN' },
        message: 'Terminal is unavailable',
      })
    ).toEqual({
      kind: 'final-error',
      statusText: 'Terminal is unavailable',
    });

    expect(
      classifyTerminalCreateError({
        data: { code: 'NOT_FOUND' },
        message: 'Sandbox is not available',
      })
    ).toEqual({
      kind: 'final-error',
      statusText: 'Terminal session was not found',
    });
  });

  it('stops retrying for permanent access and session errors', () => {
    expect(
      classifyTerminalCreateError({
        data: { code: 'FORBIDDEN' },
        message: 'Terminal is only available for interactive Cloud Agent sessions',
      })
    ).toEqual({
      kind: 'final-error',
      statusText: 'Terminal is only available for interactive Cloud Agent sessions',
    });

    expect(
      classifyTerminalCreateError({
        data: { code: 'NOT_FOUND' },
        message: 'Session not found',
      })
    ).toEqual({
      kind: 'final-error',
      statusText: 'Terminal session was not found',
    });
  });

  it('gives typed codes precedence over unrelated message wording', () => {
    expect(
      classifyTerminalCreateError({
        data: { code: 'FORBIDDEN', error: 'TERMINAL_WORKSPACE_NOT_READY' },
        message: 'PTY allocation failed',
      })
    ).toEqual({ kind: 'retry', statusText: 'Waiting for workspace' });

    expect(
      classifyTerminalCreateError({
        data: { code: 'SERVICE_UNAVAILABLE', error: 'TERMINAL_WRAPPER_NOT_READY' },
        message: 'Session not found',
      })
    ).toEqual({ kind: 'retry', statusText: 'Waiting for terminal' });

    expect(
      classifyTerminalCreateError({
        data: {
          code: 'PRECONDITION_FAILED',
          clientError: { code: 'TERMINAL_WRAPPER_NOT_READY', retryable: true },
        },
        message: 'Terminal is only available for interactive Cloud Agent sessions',
      })
    ).toEqual({ kind: 'retry', statusText: 'Waiting for terminal' });

    expect(
      classifyTerminalCreateError({
        data: {
          code: 'PRECONDITION_FAILED',
          clientError: { code: 'TERMINAL_SANDBOX_SLEEPING', retryable: false },
        },
        message: 'PTY allocation failed',
      })
    ).toEqual({ kind: 'sleeping', statusText: 'PTY allocation failed' });
  });

  it('never retries typed non-retryable codes even with retryable message wording', () => {
    const retryableMessage = 'Terminal is unavailable until the workspace is prepared';

    expect(
      classifyTerminalCreateError({
        data: { error: 'TERMINAL_PROTOCOL_ERROR' },
        message: retryableMessage,
      })
    ).toEqual({ kind: 'final-error', statusText: retryableMessage });

    expect(
      classifyTerminalCreateError({
        data: { error: 'TERMINAL_REQUEST_FAILED' },
        message: 'Wrapper request timed out',
      })
    ).toEqual({ kind: 'final-error', statusText: 'Wrapper request timed out' });

    expect(
      classifyTerminalCreateError({
        data: { error: 'TERMINAL_ACCESS_DENIED' },
        message: 'Wrapper is not connected',
      })
    ).toEqual({ kind: 'final-error', statusText: 'Wrapper is not connected' });

    expect(
      classifyTerminalCreateError({
        data: { error: 'TERMINAL_SESSION_NOT_FOUND' },
        message: 'Terminal is unavailable',
      })
    ).toEqual({ kind: 'final-error', statusText: 'Terminal session was not found' });

    expect(
      classifyTerminalCreateError({
        data: { error: 'TERMINAL_SANDBOX_SLEEPING' },
        message: 'Terminal is only available after the workspace is prepared',
      })
    ).toEqual({
      kind: 'sleeping',
      statusText: 'Terminal is only available after the workspace is prepared',
    });
  });

  it('falls back to canonical status text when the error message is empty or non-string', () => {
    expect(
      classifyTerminalCreateError({
        data: { error: 'TERMINAL_SANDBOX_SLEEPING' },
        message: 42,
      })
    ).toEqual({
      kind: 'sleeping',
      statusText: 'The sandbox is sleeping. Send a message to resume.',
    });

    expect(
      classifyTerminalCreateError({
        data: { error: 'TERMINAL_ACCESS_DENIED' },
        message: '',
      })
    ).toEqual({
      kind: 'final-error',
      statusText: 'Terminal is not available for this session',
    });

    expect(classifyTerminalCreateError({ data: { error: 'TERMINAL_SESSION_NOT_FOUND' } })).toEqual({
      kind: 'final-error',
      statusText: 'Terminal session was not found',
    });

    expect(
      classifyTerminalCreateError({
        data: { error: 'TERMINAL_PROTOCOL_ERROR' },
        message: 42,
      })
    ).toEqual({ kind: 'final-error', statusText: 'Terminal is unavailable' });
  });

  it('classifies typed and legacy signals under shape.data envelopes', () => {
    expect(
      classifyTerminalCreateError({
        shape: {
          data: {
            code: 'FORBIDDEN',
            error: 'TERMINAL_WORKSPACE_NOT_READY',
            retryable: true,
          },
        },
        message: 'PTY allocation failed',
      })
    ).toEqual({ kind: 'retry', statusText: 'Waiting for workspace' });

    expect(
      classifyTerminalCreateError({
        shape: {
          data: {
            code: 'SERVICE_UNAVAILABLE',
            clientError: { code: 'TERMINAL_REQUEST_FAILED', retryable: false },
          },
        },
        message: 'Wrapper request timed out',
      })
    ).toEqual({ kind: 'final-error', statusText: 'Wrapper request timed out' });

    expect(
      classifyTerminalCreateError({
        shape: { data: { code: 'FORBIDDEN' } },
        message: 'Unrelated wording',
      })
    ).toEqual({ kind: 'final-error', statusText: 'Unrelated wording' });

    expect(
      classifyTerminalCreateError({
        shape: { data: { code: 'NOT_FOUND' } },
        message: 'Unrelated wording',
      })
    ).toEqual({ kind: 'final-error', statusText: 'Terminal session was not found' });

    expect(
      classifyTerminalCreateError({
        shape: { data: { code: 'PRECONDITION_FAILED' } },
        message: 'Unrelated wording',
      })
    ).toEqual({ kind: 'final-error', statusText: 'Unrelated wording' });
  });
});

describe('classifyTerminalSocketClose', () => {
  it('does not retry when another browser connection takes over', () => {
    expect(
      classifyTerminalSocketClose({ code: 4000, reason: 'Terminal connection replaced' })
    ).toEqual({
      kind: 'replaced',
      statusText: 'Terminal is open in another window',
    });
  });

  it('treats normal PTY completion as shell exit', () => {
    expect(classifyTerminalSocketClose({ code: 1000, reason: 'PTY session ended' })).toEqual({
      kind: 'exited',
      statusText: 'Terminal exited',
    });
  });

  it('treats a clean non-exit close as a final disconnect', () => {
    expect(classifyTerminalSocketClose({ code: 1000, reason: 'Terminal closed' })).toEqual({
      kind: 'final-error',
      statusText: 'Terminal disconnected',
    });
  });

  it('treats a missing terminal as a final not-found failure', () => {
    expect(classifyTerminalSocketClose({ code: 4004, reason: 'No such terminal' })).toEqual({
      kind: 'final-error',
      statusText: 'Terminal session was not found',
    });
  });

  it('retries reauthentication and abnormal network or upstream failures', () => {
    expect(classifyTerminalSocketClose({ code: 4001, reason: 'Credential expired' })).toEqual({
      kind: 'retry',
      statusText: 'Reconnecting',
    });

    expect(classifyTerminalSocketClose({ code: 1006, reason: '' })).toEqual({
      kind: 'retry',
      statusText: 'Reconnecting',
    });

    expect(classifyTerminalSocketClose({ code: 1011, reason: 'PTY upstream error' })).toEqual({
      kind: 'retry',
      statusText: 'Reconnecting',
    });
  });
});
