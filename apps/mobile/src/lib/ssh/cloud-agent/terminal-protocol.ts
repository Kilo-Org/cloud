/**
 * The Cloud Agent terminal's mobile wire adapter over the canonical contract
 * shared with the Worker and web client.
 */
import {
  classifyTerminalClose as classifySharedTerminalClose,
  classifyTerminalLegacyError,
  getTerminalReconnectDelayMs,
  isPtyControlFrame as isSharedPtyControlFrame,
  readTerminalErrorSignal,
  readTerminalErrorTrpcCode,
  resolveTerminalWsUrl,
  TERMINAL_ERROR_CODES,
  type TerminalErrorCode,
  terminalErrorMetadata,
} from '@kilocode/app-shared/cloud-agent-error';

import { MobileUtsError, type MobileUtsErrorCode } from '@/lib/auth/uts-error';

/**
 * Transient UTS ticket refusals worth another attempt. Every other OAuth error
 * code (`invalid_dpop_proof`, `invalid_request`, `invalid_client`,
 * `unauthorized_client`, `server_error`, `widget_signer_unavailable`, etc.) is
 * treated as final so the terminal fails fast instead of looping.
 */
const RETRYABLE_TICKET_REFUSALS = {
  temporarily_unavailable: true,
  use_dpop_nonce: true,
  invalid_response: true,
} as const satisfies Partial<Record<MobileUtsErrorCode, true>>;

/** UTS ticket refusals that represent a definite authorization/scope denial. */
const FORBIDDEN_TICKET_REFUSALS = {
  access_denied: true,
  invalid_target: true,
  invalid_scope: true,
  invalid_grant: true,
  resource_not_available: true,
  superseded: true,
} as const satisfies Partial<Record<MobileUtsErrorCode, true>>;

/** A socket payload: the shell's bytes, or the text of a Worker control frame. */
export type TerminalFrame = { kind: 'binary'; data: ArrayBuffer } | { kind: 'text'; text: string };

/** What a failed create or ticket refresh means for the screen. */
type TerminalFailure =
  | { kind: 'stopped' }
  | { kind: 'retry'; waitingForWorkspace: boolean }
  | { kind: 'final'; reason: 'not-found' | 'forbidden' | 'unavailable' };

/** What a closed terminal socket means for the screen. */
type TerminalCloseOutcome =
  | { kind: 'exited' }
  | { kind: 'disconnected' }
  | { kind: 'replaced' }
  | { kind: 'retry' };

export { resolveTerminalWsUrl };

/**
 * The socket delivers text or binary frames, and a binary frame is what a pty
 * printed. Anything else the platform hands over is dropped rather than guessed
 * at.
 */
export function parseTerminalFrame(raw: unknown): TerminalFrame | null {
  if (raw instanceof ArrayBuffer) {
    return { kind: 'binary', data: raw };
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the WebSocket message payload is untrusted; typeof is the entry-boundary decode
  if (typeof raw === 'string') {
    return { kind: 'text', text: raw };
  }
  return null;
}

/**
 * A frame that carries terminal state rather than bytes: the Worker prefixes
 * its control payloads with a NUL byte, and a cursor update arrives as JSON.
 * Writing one into the terminal would paint it.
 */
export function isPtyControlFrame(frame: TerminalFrame): boolean {
  return isSharedPtyControlFrame(frame.kind === 'binary' ? frame.data : frame.text);
}

/** Backoff for a lost terminal socket: one second, doubling, capped at five. */
export function terminalReconnectDelayMs(
  attempt: number,
  options: { baseDelayMs?: number; maxDelayMs?: number } = {}
): number {
  return getTerminalReconnectDelayMs(attempt, options);
}

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the error payload is untrusted; typeof is the entry-boundary decode
  if (error !== null && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the error payload is untrusted; typeof is the entry-boundary decode
    return typeof message === 'string' ? message : '';
  }
  return '';
}

function failureForTerminalError(code: TerminalErrorCode): TerminalFailure {
  const metadata = terminalErrorMetadata(code);
  if (metadata.connection === 'sleeping') {
    return { kind: 'stopped' };
  }
  if (metadata.connection === 'retry') {
    return {
      kind: 'retry',
      waitingForWorkspace: code === TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY,
    };
  }
  if (code === TERMINAL_ERROR_CODES.SESSION_NOT_FOUND) {
    return { kind: 'final', reason: 'not-found' };
  }
  if (code === TERMINAL_ERROR_CODES.ACCESS_DENIED) {
    return { kind: 'final', reason: 'forbidden' };
  }
  return { kind: 'final', reason: 'unavailable' };
}

/**
 * A create or refresh that failed. A missing session or an interactive-only one
 * can never succeed here, so those two are final; a sandbox that is asleep and
 * a wrapper that is not ready are both worth another attempt.
 */
export function classifyTerminalFailure(error: unknown): TerminalFailure {
  if (error instanceof MobileUtsError) {
    if (Object.hasOwn(RETRYABLE_TICKET_REFUSALS, error.code)) {
      return { kind: 'retry', waitingForWorkspace: false };
    }
    return {
      kind: 'final',
      reason: Object.hasOwn(FORBIDDEN_TICKET_REFUSALS, error.code) ? 'forbidden' : 'unavailable',
    };
  }

  const signal = readTerminalErrorSignal(error);
  if (signal.code !== undefined) {
    return failureForTerminalError(signal.code);
  }

  const message = readErrorMessage(error);
  const trpcCode = readTerminalErrorTrpcCode(error);
  const code = classifyTerminalLegacyError({
    message,
    ...(trpcCode === undefined ? {} : { trpcCode }),
    answeredByServer: trpcCode !== undefined,
  });
  if (code === undefined) {
    return { kind: 'retry', waitingForWorkspace: false };
  }
  return failureForTerminalError(code);
}

/** A clean close with a pty exit was the shell ending; anything else is not. */
export function classifyTerminalClose(event: {
  code: number;
  reason: string;
}): TerminalCloseOutcome {
  return { kind: classifySharedTerminalClose(event) };
}
