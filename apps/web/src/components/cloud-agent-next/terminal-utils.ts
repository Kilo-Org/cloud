import {
  TERMINAL_ERROR_CODES,
  classifyTerminalLegacyError,
  readTerminalErrorSignal,
  readTerminalErrorTrpcCode,
  terminalErrorMetadata,
  type TerminalErrorCode,
} from '@cloud-agent-shared/terminal-errors';
import { SANDBOX_STATUS_DETAIL_MESSAGES } from '@/routers/cloud-agent-next-schemas';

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

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (!error || typeof error !== 'object') return '';
  if ('message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  if ('shape' in error) {
    const shape = (error as { shape?: unknown }).shape;
    if (shape && typeof shape === 'object' && 'message' in shape) {
      const message = (shape as { message?: unknown }).message;
      if (typeof message === 'string') return message;
    }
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
      statusText: message || SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped,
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
  // Typed terminal codes take precedence over legacy message and tRPC-code matching.
  const { code: typedCode } = readTerminalErrorSignal(error);
  if (typedCode !== undefined) {
    return decisionForTerminalError(typedCode, message);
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
  if (event.code === 4000) {
    return { kind: 'replaced', statusText: 'Terminal is open in another window' };
  }

  if (event.code === 1000 && event.reason.includes('PTY session ended')) {
    return { kind: 'exited', statusText: 'Terminal exited' };
  }

  if (event.code === 1000) {
    return { kind: 'final-error', statusText: 'Terminal disconnected' };
  }

  return { kind: 'retry', statusText: 'Reconnecting' };
}
