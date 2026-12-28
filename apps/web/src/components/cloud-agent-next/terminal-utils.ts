import {
  TERMINAL_SANDBOX_SLEEPING_MESSAGE,
  classifyTerminalClose,
  classifyTerminalError,
  readTerminalErrorMessage,
  type TerminalCloseOutcome,
  type TerminalErrorClassification,
} from '@kilocode/app-shared/control-plane';

export {
  isTerminalControlFrame as isPtyControlFrame,
  resolveTerminalWsUrl as resolveCloudAgentTerminalWsUrl,
  terminalReconnectDelayMs as getTerminalReconnectDelayMs,
} from '@kilocode/app-shared/control-plane';

export type TerminalConnectionDecision =
  | { kind: 'retry'; statusText: string }
  | { kind: 'final-error'; statusText: string }
  | { kind: 'sleeping'; statusText: string }
  | { kind: 'replaced'; statusText: string }
  | { kind: 'exited'; statusText: string };

function decisionForTerminalError(
  classification: TerminalErrorClassification,
  message: string
): TerminalConnectionDecision {
  if (classification.kind === 'sleeping') {
    return {
      kind: 'sleeping',
      statusText: message || TERMINAL_SANDBOX_SLEEPING_MESSAGE,
    };
  }

  if (classification.kind === 'retry') {
    return {
      kind: 'retry',
      statusText: classification.waitingForWorkspace
        ? 'Waiting for workspace'
        : 'Waiting for terminal',
    };
  }

  if (classification.reason === 'not-found') {
    return { kind: 'final-error', statusText: 'Terminal session was not found' };
  }

  if (classification.reason === 'forbidden') {
    return {
      kind: 'final-error',
      statusText: message || 'Terminal is not available for this session',
    };
  }

  return { kind: 'final-error', statusText: message || 'Terminal is unavailable' };
}

export function classifyTerminalCreateError(error: unknown): TerminalConnectionDecision {
  return decisionForTerminalError(classifyTerminalError(error), readTerminalErrorMessage(error));
}

function decisionForTerminalClose(outcome: TerminalCloseOutcome): TerminalConnectionDecision {
  switch (outcome.kind) {
    case 'replaced': {
      return { kind: 'replaced', statusText: 'Terminal is open in another window' };
    }
    case 'exited': {
      return { kind: 'exited', statusText: 'Terminal exited' };
    }
    case 'not-found': {
      return { kind: 'final-error', statusText: 'Terminal session was not found' };
    }
    case 'disconnected': {
      return { kind: 'final-error', statusText: 'Terminal disconnected' };
    }
    case 'retry': {
      return { kind: 'retry', statusText: 'Reconnecting' };
    }
  }
}

export function classifyTerminalSocketClose(event: {
  code: number;
  reason: string;
}): TerminalConnectionDecision {
  return decisionForTerminalClose(classifyTerminalClose(event));
}
