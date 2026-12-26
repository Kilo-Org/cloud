/**
 * The Cloud Agent terminal's wire contract.
 *
 * The Worker and the web client already define what a terminal socket sends and
 * how its failures read; this module is the mobile port of those rules
 * (`apps/web/src/components/cloud-agent-next/terminal-utils.ts`) so the two
 * clients agree. Nothing here renders copy: a failure names what happened and
 * the screen chooses its own words.
 */
import { RETRYABLE_WRAPPER_MESSAGES } from '@kilocode/app-shared/cloud-agent-error';
import { z } from 'zod';

import { MobileUtsError, type MobileUtsErrorCode } from '@/lib/auth/uts-error';

/** Server copy for a sandbox that went to sleep; the pty is gone with it. */
const SANDBOX_SLEEPING_MESSAGE = 'The sandbox is sleeping. Send a message to resume.';

/**
 * The control-plane refusals that mean "try again shortly": the wrapper is
 * still coming up or busy, so the same call succeeds once it is ready.
 */
const RETRYABLE_MESSAGES = [
  'Terminal unavailable until the workspace is prepared',
  'Terminal is only available after the workspace is prepared',
  'Terminal is unavailable because the session wrapper is not healthy',
  'Terminal is unavailable',
  'Sandbox is not available',
  ...RETRYABLE_WRAPPER_MESSAGES,
] as const;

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
type TerminalCloseOutcome = { kind: 'exited' } | { kind: 'disconnected' } | { kind: 'retry' };

/** A tRPC failure's machine-readable reason, when the call carried one. */
const errorCodeSchema = z.object({ data: z.object({ code: z.string() }) });

const errorMessageSchema = z.object({ message: z.string() });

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

function readErrorCode(error: unknown): string | undefined {
  const parsed = errorCodeSchema.safeParse(error);
  return parsed.success ? parsed.data.data.code : undefined;
}

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  const parsed = errorMessageSchema.safeParse(error);
  return parsed.success ? parsed.data.message : '';
}

function isRetryableMessage(message: string): boolean {
  return (
    RETRYABLE_MESSAGES.some(candidate => message === candidate) ||
    message.includes('session wrapper is not running')
  );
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

  const code = readErrorCode(error);
  const message = readErrorMessage(error);

  if (message === SANDBOX_SLEEPING_MESSAGE) {
    return { kind: 'stopped' };
  }

  if (code === 'NOT_FOUND' || message === 'Session not found') {
    return { kind: 'final', reason: 'not-found' };
  }

  if (code === 'FORBIDDEN' || message.includes('interactive Cloud Agent')) {
    return { kind: 'final', reason: 'forbidden' };
  }

  if (code === undefined) {
    return { kind: 'retry', waitingForWorkspace: false };
  }

  if (isRetryableMessage(message)) {
    return { kind: 'retry', waitingForWorkspace: message.includes('workspace is prepared') };
  }

  return { kind: 'final', reason: 'unavailable' };
}

/** A clean close with a pty exit was the shell ending; anything else is not. */
export function classifyTerminalClose(event: {
  code: number;
  reason: string;
}): TerminalCloseOutcome {
  if (event.code === 1000 && event.reason.includes('PTY session ended')) {
    return { kind: 'exited' };
  }

  if (event.code === 1000) {
    return { kind: 'disconnected' };
  }

  return { kind: 'retry' };
}
