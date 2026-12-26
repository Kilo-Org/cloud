/**
 * Re-export of the canonical terminal error contract owned by
 * `@kilocode/cloud-agent-sdk/terminal-protocol`. Existing
 * `@cloud-agent-shared/terminal-errors` imports keep their surface.
 */
export {
  TERMINAL_ACCESS_DENIED_PREFIX,
  TERMINAL_ERROR_CODES,
  TERMINAL_ERROR_METADATA,
  TERMINAL_INTERACTIVE_SESSION_FRAGMENT,
  TERMINAL_SESSION_NOT_FOUND_MESSAGE,
  TERMINAL_WORKSPACE_NOT_READY_MESSAGE,
  TERMINAL_WORKSPACE_PREPARED_FRAGMENT,
  TERMINAL_WRAPPER_NOT_RUNNING_FRAGMENT,
  classifyTerminalErrorMessage,
  classifyTerminalLegacyError,
  isTerminalErrorCode,
  readTerminalErrorSignal,
  readTerminalErrorTrpcCode,
  terminalErrorCause,
  terminalErrorMetadata,
  terminalErrorRetryable,
  terminalErrorTrpcCode,
} from '@kilocode/cloud-agent-sdk/terminal-protocol';
export type {
  TerminalConnectionKind,
  TerminalErrorCode,
  TerminalErrorMetadata,
  TerminalErrorSignal,
  TerminalLegacyErrorInput,
  TerminalTrpcCode,
} from '@kilocode/cloud-agent-sdk/terminal-protocol';
