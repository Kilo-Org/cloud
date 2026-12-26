import {
  TERMINAL_ERROR_CODES,
  TERMINAL_SANDBOX_SLEEPING_MESSAGE,
  classifyTerminalFailure,
  classifyTerminalSocketClose as classifyTerminalSocketCloseOutcome,
  isPtyControlFrame,
  resolveTerminalWsUrl,
  terminalErrorMetadata,
  terminalReconnectDelayMs,
  type TerminalErrorCode,
} from '@kilocode/cloud-agent-sdk/terminal-protocol';

export {
  isPtyControlFrame,
  resolveTerminalWsUrl as resolveCloudAgentTerminalWsUrl,
  terminalReconnectDelayMs as getTerminalReconnectDelayMs,
};

export type TerminalConnectionDecision =
  | { kind: 'retry'; statusText: string }
  | { kind: 'final-error'; statusText: string }
  | { kind: 'sleeping'; statusText: string }
  | { kind: 'replaced'; statusText: string }
  | { kind: 'exited'; statusText: string };

function decisionForTerminalError(
  code: TerminalErrorCode | undefined,
  message: string
): TerminalConnectionDecision {
  if (code === undefined) {
    return { kind: 'retry', statusText: 'Waiting for terminal' };
  }

  const metadata = terminalErrorMetadata(code);

  if (metadata.connection === 'sleeping') {
    return {
      kind: 'sleeping',
      statusText: message || TERMINAL_SANDBOX_SLEEPING_MESSAGE,
    };
  }

  if (metadata.retryable) {
    return {
      kind: 'retry',
      statusText:
        code === TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY
          ? 'Waiting for workspace'
          : 'Waiting for terminal',
    };
  }

  if (code === TERMINAL_ERROR_CODES.SESSION_NOT_FOUND) {
    return { kind: 'final-error', statusText: 'Terminal session was not found' };
  }

  if (code === TERMINAL_ERROR_CODES.ACCESS_DENIED) {
    return {
      kind: 'final-error',
      statusText: message || 'Terminal is not available for this session',
    };
  }

  return { kind: 'final-error', statusText: message || 'Terminal is unavailable' };
}

export function classifyTerminalCreateError(error: unknown): TerminalConnectionDecision {
  const outcome = classifyTerminalFailure(error);
  return decisionForTerminalError(outcome.code, outcome.message);
}

export function classifyTerminalSocketClose(event: {
  code: number;
  reason: string;
}): TerminalConnectionDecision {
  const outcome = classifyTerminalSocketCloseOutcome(event);
  switch (outcome.kind) {
    case 'replaced':
      return { kind: 'replaced', statusText: 'Terminal is open in another window' };
    case 'exited':
      return { kind: 'exited', statusText: 'Terminal exited' };
    case 'disconnected':
      return { kind: 'final-error', statusText: 'Terminal disconnected' };
    case 'retry':
      return { kind: 'retry', statusText: 'Reconnecting' };
  }
}
