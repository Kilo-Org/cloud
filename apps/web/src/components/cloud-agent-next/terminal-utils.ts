import {
  TERMINAL_ERROR_CODES,
  TERMINAL_SANDBOX_SLEEPING_MESSAGE,
  classifyTerminalClose as classifySharedTerminalClose,
  classifyTerminalLegacyError,
  getTerminalReconnectDelayMs as getSharedTerminalReconnectDelayMs,
  isPtyControlFrame as isSharedPtyControlFrame,
  readTerminalErrorSignal,
  readTerminalErrorTrpcCode,
  resolveTerminalWsUrl,
  terminalErrorMetadata,
  type TerminalErrorCode,
} from '@kilocode/app-shared/cloud-agent-error';

export function resolveCloudAgentTerminalWsUrl(wsUrl: string, baseUrl: string): string {
  return resolveTerminalWsUrl(wsUrl, baseUrl);
}

export function isPtyControlFrame(data: string | ArrayBuffer): boolean {
  return isSharedPtyControlFrame(data);
}

export function getTerminalReconnectDelayMs(
  attempt: number,
  options: { baseDelayMs?: number; maxDelayMs?: number } = {}
): number {
  return getSharedTerminalReconnectDelayMs(attempt, options);
}

export type TerminalConnectionDecision =
  | { kind: 'retry'; statusText: string }
  | { kind: 'final-error'; statusText: string }
  | { kind: 'sleeping'; statusText: string }
  | { kind: 'replaced'; statusText: string }
  | { kind: 'exited'; statusText: string };

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    return typeof message === 'string' ? message : '';
  }
  return '';
}

function decisionForTerminalError(
  code: TerminalErrorCode,
  message: string
): TerminalConnectionDecision {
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
  const message = readErrorMessage(error);
  const signal = readTerminalErrorSignal(error);
  if (signal.code !== undefined) {
    return decisionForTerminalError(signal.code, message);
  }

  const trpcCode = readTerminalErrorTrpcCode(error);
  const code = classifyTerminalLegacyError({
    message,
    ...(trpcCode === undefined ? {} : { trpcCode }),
    answeredByServer: trpcCode !== undefined,
  });
  if (code === undefined) {
    return { kind: 'retry', statusText: 'Waiting for terminal' };
  }
  return decisionForTerminalError(code, message);
}

export function classifyTerminalSocketClose(event: {
  code: number;
  reason: string;
}): TerminalConnectionDecision {
  switch (classifySharedTerminalClose(event)) {
    case 'replaced': {
      return { kind: 'replaced', statusText: 'Terminal is open in another window' };
    }
    case 'exited': {
      return { kind: 'exited', statusText: 'Terminal exited' };
    }
    case 'disconnected': {
      return { kind: 'final-error', statusText: 'Terminal disconnected' };
    }
    case 'retry': {
      return { kind: 'retry', statusText: 'Reconnecting' };
    }
  }
}
