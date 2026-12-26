/**
 * The Cloud Agent terminal's wire contract, adapted for the mobile screen.
 *
 * The shared rules live in `@kilocode/cloud-agent-sdk/terminal-protocol` so web
 * and mobile cannot drift. Nothing here renders copy: a failure names what
 * happened and the screen chooses its own words.
 */
import {
  classifyTerminalFailure as classifyTerminalFailureShared,
  classifyTerminalSocketClose,
  isPtyControlFrame,
  parseTerminalFrame,
  resolveTerminalWsUrl,
  TERMINAL_ERROR_CODES,
  type TerminalFrame,
  terminalReconnectDelayMs,
  type TerminalSocketCloseOutcome,
} from '@kilocode/cloud-agent-sdk/terminal-protocol';

import { MobileUtsError } from '@/lib/auth/uts-error';

export {
  classifyTerminalSocketClose as classifyTerminalClose,
  isPtyControlFrame,
  parseTerminalFrame,
  resolveTerminalWsUrl,
  terminalReconnectDelayMs,
  type TerminalFrame,
};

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
} as const;

/** UTS ticket refusals that represent a definite authorization/scope denial. */
const FORBIDDEN_TICKET_REFUSALS = {
  access_denied: true,
  invalid_target: true,
  invalid_scope: true,
  invalid_grant: true,
  resource_not_available: true,
  superseded: true,
} as const;

/** What a failed create or ticket refresh means for the screen. */
export type TerminalFailure =
  | { kind: 'stopped' }
  | { kind: 'retry'; waitingForWorkspace: boolean }
  | { kind: 'final'; reason: 'not-found' | 'forbidden' | 'unavailable' };

/** What a closed terminal socket means for the screen. */
export type TerminalCloseOutcome = TerminalSocketCloseOutcome;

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

  const outcome = classifyTerminalFailureShared(error);

  if (outcome.kind === 'sleeping') {
    return { kind: 'stopped' };
  }

  if (outcome.kind === 'retry') {
    return {
      kind: 'retry',
      waitingForWorkspace: outcome.code === TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY,
    };
  }

  if (outcome.code === TERMINAL_ERROR_CODES.SESSION_NOT_FOUND) {
    return { kind: 'final', reason: 'not-found' };
  }

  if (outcome.code === TERMINAL_ERROR_CODES.ACCESS_DENIED) {
    return { kind: 'final', reason: 'forbidden' };
  }

  return { kind: 'final', reason: 'unavailable' };
}
