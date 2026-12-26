/**
 * The Cloud Agent terminal's wire contract.
 *
 * The terminal error, close-code, and close-classification rules live in the
 * runtime-neutral shared contract so the Worker, web, and mobile agree. This
 * module keeps the mobile-specific pieces: frame parsing, URL resolution,
 * reconnect backoff, and UTS ticket refusal classification.
 */
import {
  classifyTerminalClose,
  classifyTerminalError,
  type TerminalCloseOutcome,
} from '@kilocode/app-shared/control-plane';

import { MobileUtsError, type MobileUtsErrorCode } from '@/lib/auth/uts-error';

export { classifyTerminalClose, type TerminalCloseOutcome };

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
 * The socket URL the control plane hands back is a path on the Worker, so it is
 * resolved against the Worker base and its HTTP scheme becomes the WebSocket
 * one.
 */
export function resolveTerminalWsUrl(wsUrl: string, baseUrl: string): string {
  if (wsUrl.length === 0) {
    throw new Error('Terminal WebSocket URL is missing');
  }

  const url = /^(wss?|https?):\/\//i.test(wsUrl) ? new URL(wsUrl) : new URL(wsUrl, baseUrl);

  if (url.protocol === 'http:') {
    url.protocol = 'ws:';
  } else if (url.protocol === 'https:') {
    url.protocol = 'wss:';
  }

  return url.toString();
}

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
  if (frame.kind === 'binary') {
    const bytes = new Uint8Array(frame.data);
    return bytes.length > 0 && bytes[0] === 0x00;
  }

  const { text } = frame;
  if (text.length > 0 && text.codePointAt(0) === 0) {
    return true;
  }
  if (!text.startsWith('{')) {
    return false;
  }

  try {
    return isCursorControlPayload(JSON.parse(text));
  } catch {
    return false;
  }
}

function isCursorControlPayload(value: unknown): boolean {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JSON.parse output is untrusted; typeof distinguishes objects from primitives and null
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'cursor') {
    return false;
  }
  const cursor = (value as { cursor?: unknown }).cursor;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the parsed cursor field is untrusted JSON; typeof validates its primitive kind
  return typeof cursor === 'number' || typeof cursor === 'string';
}

/** Backoff for a lost terminal socket: one second, doubling, capped at five. */
export function terminalReconnectDelayMs(
  attempt: number,
  options: { baseDelayMs?: number; maxDelayMs?: number } = {}
): number {
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 5_000;
  const normalizedAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(baseDelayMs * 2 ** normalizedAttempt, maxDelayMs);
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
