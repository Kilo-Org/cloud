/**
 * The Cloud Agent terminal's wire contract.
 *
 * The terminal error, close-code, close-classification, URL, control-frame,
 * and reconnect rules live in the runtime-neutral shared contract so the
 * Worker, web, and mobile agree. This module keeps the mobile-specific pieces:
 * frame parsing and UTS ticket refusal classification.
 */
import { classifyTerminalError, isTerminalControlFrame } from '@kilocode/app-shared/control-plane';

import { MobileUtsError, type MobileUtsErrorCode } from '@/lib/auth/uts-error';

export {
  classifyTerminalClose,
  resolveTerminalWsUrl,
  terminalReconnectDelayMs,
} from '@kilocode/app-shared/control-plane';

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
  return isTerminalControlFrame(frame.kind === 'binary' ? frame.data : frame.text);
}

/**
 * A create or refresh that failed. Mobile UTS ticket refusals keep their own
 * policy; every other failure follows the shared structured terminal error
 * contract before falling back to legacy tRPC codes and message wording.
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

  const failure = classifyTerminalError(error);
  if (failure.kind === 'retry') {
    return { kind: 'retry', waitingForWorkspace: failure.waitingForWorkspace };
  }
  if (failure.kind === 'sleeping') {
    return { kind: 'stopped' };
  }
  return { kind: 'final', reason: failure.reason };
}
