export * from './notification-preview-modes';

/**
 * Canonical terminal output normalization, ANSI stripping, and bounded cache
 * contract, re-exported through this existing package entrypoint so web and
 * mobile share one implementation without a separate package export.
 */
export {
  clearNormalizeTerminalOutputCache,
  normalizeTerminalOutput,
  stripAnsi,
} from './terminal-output';

/**
 * The message the server puts on a mobile control-plane call that outlived its
 * procedure budget (`packages/web-shared/src/lib/trpc/control-plane-budget.ts`).
 *
 * The tRPC wire carries only the error code and message, so this string is the
 * one signal a client has for "the server was too slow to answer" — it must
 * stay identical on both sides, which is why it lives here.
 */
export const CONTROL_PLANE_TIMEOUT_MESSAGE = 'Control-plane request timed out';

/**
 * The tRPC error wire contract and client envelope readers shared by web and
 * mobile, re-exported through this existing package entrypoint.
 */
export {
  hasTrpcErrorEnvelope,
  parseTrpcErrorEnvelope,
  readTrpcErrorEnvelopeData,
  readTrpcErrorEnvelopeField,
  readTrpcErrorTopLevelCode,
  readTrpcZodFlattenedError,
  TrpcErrorClientDataSchema,
  TrpcErrorWireBaseSchema,
  TrpcZodFlattenedErrorSchema,
  type TrpcErrorClientData,
  type TrpcErrorEnvelope,
} from './trpc-error-wire';

/**
 * Canonical user-data-export lifecycle contract, re-exported through this
 * existing package entrypoint so the database schema, UTS contracts, Worker,
 * and web app share one definition without a separate package export.
 */
export {
  isActiveUserDataExportStatus,
  isLeasedUserDataExportStatus,
  USER_DATA_EXPORT_ACTIVE_STATUS_SQL,
  USER_DATA_EXPORT_ACTIVE_STATUSES,
  USER_DATA_EXPORT_LEASED_STATUS_SQL,
  USER_DATA_EXPORT_LEASED_STATUSES,
  USER_DATA_EXPORT_STATUS_SQL,
  USER_DATA_EXPORT_STATUSES,
  type UserDataExportActiveStatus,
  type UserDataExportLeasedStatus,
  type UserDataExportStatus,
} from './user-data-export-status';

/**
 * Canonical Cloud Agent terminal error and socket-close contract, re-exported
 * through this existing package entrypoint so the Worker, web, and mobile
 * share one runtime-neutral definition.
 */
export {
  classifyTerminalClose,
  classifyTerminalError,
  classifyTerminalErrorMessage,
  classifyTerminalLegacyError,
  isTerminalControlFrame,
  isTerminalErrorCode,
  readTerminalErrorMessage,
  readTerminalErrorSignal,
  readTerminalErrorTrpcCode,
  resolveTerminalWsUrl,
  TERMINAL_ACCESS_DENIED_PREFIX,
  TERMINAL_CLOSE_CODES,
  TERMINAL_ERROR_CODES,
  TERMINAL_ERROR_METADATA,
  TERMINAL_INTERACTIVE_SESSION_FRAGMENT,
  TERMINAL_SANDBOX_SLEEPING_MESSAGE,
  TERMINAL_SESSION_NOT_FOUND_MESSAGE,
  TERMINAL_WORKSPACE_NOT_READY_MESSAGE,
  TERMINAL_WORKSPACE_PREPARED_FRAGMENT,
  TERMINAL_WRAPPER_NOT_RUNNING_FRAGMENT,
  terminalErrorCause,
  terminalErrorMetadata,
  terminalErrorRetryable,
  terminalErrorTrpcCode,
  terminalReconnectDelayMs,
  type TerminalCloseOutcome,
  type TerminalConnectionKind,
  type TerminalErrorClassification,
  type TerminalErrorCode,
  type TerminalErrorMetadata,
  type TerminalErrorSignal,
  type TerminalLegacyErrorInput,
  type TerminalTrpcCode,
} from './terminal-contract';
