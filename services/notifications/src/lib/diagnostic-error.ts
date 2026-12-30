import { SecretUnavailableError } from '@kilocode/secrets-client';
import { DrizzleQueryError } from 'drizzle-orm';

/**
 * Fixed labels for failures that reach exported diagnostics: Worker logs, Durable Object
 * exception records and dispatch outcomes. A database error's message carries the SQL and
 * its params (push and activity tokens, user ids) and its cause; a provider error can echo
 * its response. Neither message, response, stack nor cause is ever copied into a label.
 */
const ERROR_CLASSES = [
  'DrizzleQueryError',
  'SecretUnavailableError',
  'TypeError',
  'Error',
  'non_error',
] as const;
type ErrorClass = (typeof ERROR_CLASSES)[number];

const DIAGNOSTIC_STAGES = [
  'presence_lookup',
  'push_token_lookup',
  'stale_push_token_cleanup',
  'cleanup_alarm',
  'receipt_enqueue',
  'accepted_bookkeeping',
  'expo_send',
  'receipt_check',
  'activity_token_cleanup',
  'glanceable_refresh',
  'session_follow_lookup',
  'session_ownership_lookup',
  'session_lookup',
  'organization_access_lookup',
  'preference_lookup',
  'legacy_state_drain',
  'legacy_state_clear',
  'internal_dispatch_push',
  'session_card_delivery',
] as const;
export type DiagnosticStage = (typeof DIAGNOSTIC_STAGES)[number];

// Exactly the messages `NotificationDiagnosticError` builds, and nothing else.
const DIAGNOSTIC_MESSAGE = new RegExp(
  `^notifications_(?:${DIAGNOSTIC_STAGES.join('|')})_failed \\((?:${ERROR_CLASSES.join('|')})(?:; expo_code=UNAUTHORIZED)?(?:; status=40[13])?\\)$`
);

// A rejected Expo access token (a credential rollback, a revoked token) must stay visible:
// the SDK's request error carries the API `code` and the HTTP `statusCode`, and only these
// allowlisted values are projected.
type ExpoAuthCode = 'UNAUTHORIZED';
type AuthStatus = 401 | 403;

const EXPO_RECEIPT_ERROR_CODES = [
  'DeveloperError',
  'DeviceNotRegistered',
  'ExpoError',
  'InvalidCredentials',
  'MessageRateExceeded',
  'MessageTooBig',
  'MismatchSenderId',
  'ProviderError',
] as const;

export type ExpoReceiptErrorLabel = (typeof EXPO_RECEIPT_ERROR_CODES)[number] | 'other' | 'none';

/** A receipt's `details.error`, reduced to the documented Expo codes. */
export function expoReceiptErrorLabel(code: string | undefined): ExpoReceiptErrorLabel {
  if (code === undefined) return 'none';
  return EXPO_RECEIPT_ERROR_CODES.find(known => known === code) ?? 'other';
}

function errorClass(error: unknown): ErrorClass {
  if (error instanceof DrizzleQueryError) return 'DrizzleQueryError';
  if (error instanceof SecretUnavailableError) return 'SecretUnavailableError';
  if (error instanceof TypeError) return 'TypeError';
  return error instanceof Error ? 'Error' : 'non_error';
}

/**
 * Carries only its stage, the original error's class and an allowlisted Expo auth code and
 * status; never the original error.
 */
export class NotificationDiagnosticError extends Error {
  readonly stage: DiagnosticStage;
  readonly errorClass: ErrorClass;
  readonly expoCode: ExpoAuthCode | undefined;
  readonly httpStatus: AuthStatus | undefined;

  constructor(stage: DiagnosticStage, error: unknown) {
    const originalClass = errorClass(error);
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    const status = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
    const expoCode = code === 'UNAUTHORIZED' ? code : undefined;
    const httpStatus = status === 401 || status === 403 ? status : undefined;
    const labels = [
      originalClass,
      ...(expoCode === undefined ? [] : [`expo_code=${expoCode}`]),
      ...(httpStatus === undefined ? [] : [`status=${httpStatus}`]),
    ];
    super(`notifications_${stage}_failed (${labels.join('; ')})`);
    this.name = 'NotificationDiagnosticError';
    this.stage = stage;
    this.errorClass = originalClass;
    this.expoCode = expoCode;
    this.httpStatus = httpStatus;
  }
}

/** An inner stage that already redacted the failure keeps its more specific label. */
export function toDiagnosticError(
  stage: DiagnosticStage,
  error: unknown
): NotificationDiagnosticError {
  return error instanceof NotificationDiagnosticError
    ? error
    : new NotificationDiagnosticError(stage, error);
}

export async function withDiagnosticStage<T>(
  stage: DiagnosticStage,
  run: () => PromiseLike<T>
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toDiagnosticError(stage, error);
  }
}

// Workers RPC re-raises a thrown error with its class name folded into the message.
const RPC_MESSAGE_PREFIX = 'NotificationDiagnosticError: ';

/**
 * A Durable Object's thrown diagnostic reaches its RPC caller as a plain `Error` whose
 * message is `NotificationDiagnosticError: <label>`. Only that exact prefix is stripped, and
 * the rest is kept only when it is exactly a label this module builds; anything else (a
 * transport failure, an unwrapped error, any other prefix) is reduced like any other failure.
 */
export function diagnosticMessageAcrossRpc(stage: DiagnosticStage, reason: unknown): string {
  if (reason instanceof Error) {
    const label = reason.message.startsWith(RPC_MESSAGE_PREFIX)
      ? reason.message.slice(RPC_MESSAGE_PREFIX.length)
      : reason.message;
    if (DIAGNOSTIC_MESSAGE.test(label)) return label;
  }
  return toDiagnosticError(stage, reason).message;
}
