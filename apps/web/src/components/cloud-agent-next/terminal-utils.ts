import {
  TERMINAL_SANDBOX_SLEEPING_MESSAGE,
  classifyTerminalClose,
  classifyTerminalError,
  readTerminalErrorMessage,
  type TerminalCloseOutcome,
  type TerminalErrorClassification,
} from '@cloud-agent-shared/terminal-errors';

export function resolveCloudAgentTerminalWsUrl(wsUrl: string, baseUrl: string): string {
  if (!wsUrl) {
    throw new Error('Terminal WebSocket URL is missing');
  }

  const url = /^(wss?|https?):\/\//i.test(wsUrl) ? new URL(wsUrl) : new URL(wsUrl, baseUrl);

  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';

  return url.toString();
}

function isPtyCursorControlPayload(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'cursor') return false;
  const cursor = (value as { cursor: unknown }).cursor;
  return typeof cursor === 'number' || typeof cursor === 'string';
}

export function isPtyControlFrame(data: string | ArrayBuffer): boolean {
  if (data instanceof ArrayBuffer) {
    const bytes = new Uint8Array(data);
    return bytes.length > 0 && bytes[0] === 0x00;
  }

  if (data.length > 0 && data.charCodeAt(0) === 0) return true;
  if (!data.startsWith('{')) return false;

  try {
    return isPtyCursorControlPayload(JSON.parse(data));
  } catch {
    return false;
  }
}

export function getTerminalReconnectDelayMs(
  attempt: number,
  options: { baseDelayMs?: number; maxDelayMs?: number } = {}
): number {
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 5_000;
  const normalizedAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(baseDelayMs * Math.pow(2, normalizedAttempt), maxDelayMs);
}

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
