import {
  accountBlockedRefusalReason,
  type AccountBlockedRefusalReason,
} from '@kilocode/app-shared/auth';
import { z } from 'zod';
import {
  CONTROL_PLANE_TIMEOUT_MESSAGE,
  hasTrpcErrorEnvelope,
  parseTrpcErrorEnvelope,
  readTrpcErrorEnvelopeData,
  readTrpcErrorEnvelopeField,
  readTrpcErrorTopLevelCode,
} from '@kilocode/app-shared/control-plane';

import { isRequestDeadlineError } from '@/lib/telemetry/abort-classification';

// Shared tRPC error helpers. tRPC v11 client errors expose `data.code` /
// `data.message` / `data.upstreamCode`; server-shaped errors expose the same
// under `shape.data`. Anything else is treated as an unknown transient error.

const NamedErrorSchema = z.looseObject({ name: z.string() });
const StringSchema = z.string();
const EnvelopeRecordSchema = z.record(z.string(), z.unknown());

function namedError(error: unknown): string | undefined {
  const parsed = NamedErrorSchema.safeParse(error);
  return parsed.success ? parsed.data.name : undefined;
}

/**
 * True when the error is a tRPC client error: one named `TRPCClientError`, or
 * one carrying a `data` / `shape.data` envelope. A bare top-level `code` is not
 * enough — filesystem, transport and domain errors carry one too — so a caller
 * that acts on a server verdict must not read it from an unrelated error.
 */
export function isTrpcClientError(error: unknown): boolean {
  return namedError(error) === 'TRPCClientError' || hasTrpcErrorEnvelope(error);
}

/**
 * Extracts a field from an unknown tRPC error. Reads `data[field]` first,
 * then `shape.data[field]`, then (for `code`) the top-level `code`, then
 * (for `message`) `Error.message`. Returns `undefined` when no string value
 * exists.
 */
export function readTrpcErrorField(
  error: unknown,
  field: 'code' | 'message' | 'upstreamCode'
): string | undefined {
  const value = StringSchema.safeParse(readTrpcErrorEnvelopeField(error, field));
  if (value.success) {
    return value.data;
  }
  if (field === 'code') {
    return readTrpcErrorTopLevelCode(error);
  }
  if (field === 'message' && error instanceof Error) {
    return error.message;
  }
  return undefined;
}

const ErrorMessageSchema = z.looseObject({ message: z.string() });

/**
 * Whether the failure is tRPC's own answer for a procedure path the server
 * does not define.
 *
 * `@trpc/server` rejects an unknown path with `NOT_FOUND` and the message
 * `No "query"-procedure on path "…"`; that message is the signal that tells
 * it apart from every other `NOT_FOUND`, which must keep surfacing. The
 * message travels on the error itself (or a plain-object carrier), and under
 * the serialized envelope for a shaped error.
 */
export function isMissingQueryProcedureError(error: unknown): boolean {
  if (readTrpcErrorField(error, 'code') !== 'NOT_FOUND') {
    return false;
  }
  const carrier = ErrorMessageSchema.safeParse(error);
  const message =
    readTrpcErrorField(error, 'message') ?? (carrier.success ? carrier.data.message : undefined);
  return message?.includes('No "query"-procedure') === true;
}

/**
 * The tRPC codes whose envelope carries a sentence the application wrote for a
 * person. Everything else the wire can name is a framework or transport code —
 * `PARSE_ERROR`, `METHOD_NOT_SUPPORTED`, `NOT_IMPLEMENTED`,
 * `CLIENT_CLOSED_REQUEST`, `PAYLOAD_TOO_LARGE`, `TIMEOUT`,
 * `UNPROCESSABLE_CONTENT`, `INTERNAL_SERVER_ERROR`, and any code added upstream
 * — whose text nobody authored for a person. The check is an allowlist so a new
 * framework code reaches the screen as the caller's neutral line, not as
 * engineering text.
 */
const AUTHORED_REFUSAL_CODES = [
  'BAD_REQUEST',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'FORBIDDEN',
  'NOT_FOUND',
  'TOO_MANY_REQUESTS',
] as const;

type AuthoredRefusalCode = (typeof AUTHORED_REFUSAL_CODES)[number];

/**
 * Whether this envelope carries a refusal the application wrote, so its
 * sentence may be shown to a person.
 *
 * - An authored refusal, such as a duplicate name (`CONFLICT`), carries a
 *   sentence written for the person, so the caller shows it.
 * - `INTERNAL_SERVER_ERROR`, and every other code outside the allowlist,
 *   carries diagnostic text, so the caller states its own neutral line.
 * - `UNAUTHORIZED` is outside the allowlist. The one context-level auth
 *   failure is already handled by the sign-out path, and every
 *   procedure-level one carries an org-access diagnostic, so the caller
 *   states its own line for both.
 * - A non-null `zodError` names an input contract failure, which has no
 *   reading for the person, so the caller states the neutral line too.
 *
 * An envelope without a code is not a server answer, so it yields no sentence.
 */
function isAuthoredRefusal(code: string | undefined, zodError: unknown): boolean {
  if (code === undefined || !AUTHORED_REFUSAL_CODES.includes(code as AuthoredRefusalCode)) {
    return false;
  }
  if (zodError !== undefined && zodError !== null) {
    return false;
  }
  return true;
}

function envelopeDataRecord(value: unknown): Record<string, unknown> | undefined {
  const parsed = EnvelopeRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The sentence a tRPC SERVER answered with, or undefined when this error is not
 * a refusal the application wrote for a person.
 *
 * The envelope's code decides, not the presence of text: the server's formatted
 * `data` carries the code, status, path and zod error, so the sentence lives on
 * `Error.message` (`shape.data.message` when shaped). A 5xx or a validation
 * payload yields no sentence, and the caller states its neutral line.
 *
 * A transport wrapper is named `TRPCClientError` too and carries no `data`, so
 * it yields no sentence either.
 */
export function readTrpcServerMessage(error: unknown): string | undefined {
  const envelope = parseTrpcErrorEnvelope(error);
  if (!envelope) {
    return undefined;
  }
  const directData = envelopeDataRecord(envelope.data);
  if (directData !== undefined) {
    const code = StringSchema.safeParse(directData.code);
    if (!isAuthoredRefusal(code.success ? code.data : undefined, directData.zodError)) {
      return undefined;
    }
    return error instanceof Error ? error.message : undefined;
  }
  const shapedData = envelopeDataRecord(envelope.shape?.data);
  if (shapedData === undefined) {
    return undefined;
  }
  const code = StringSchema.safeParse(shapedData.code);
  const message = StringSchema.safeParse(shapedData.message);
  return isAuthoredRefusal(code.success ? code.data : undefined, shapedData.zodError) &&
    message.success
    ? message.data
    : undefined;
}

const TERMINAL_TRPC_CODES = [
  'BAD_REQUEST',
  'CONFLICT',
  'FORBIDDEN',
  'UNAUTHORIZED',
  'NOT_FOUND',
  'UNPROCESSABLE_CONTENT',
] as const;

/**
 * True only for tRPC codes the user cannot recover from by retrying.
 *
 * Each terminal code names a state the same request cannot change: a payload
 * the input contract refuses, a record that is gone, a role or account session
 * the caller has lost, an input the server will not accept, or a conflict with
 * a state that already exists, such as a duplicate name. The action that
 * produced the failure stays on screen, so the surface keeps its explanation
 * and offers no Retry, and the copy beside the form is what the person acts on.
 *
 * `PRECONDITION_FAILED` stays retryable: the person can satisfy the
 * precondition, then send the same request again. `TOO_MANY_REQUESTS` stays
 * retryable too, because waiting resolves it.
 */
export function isTerminalTrpcCode(code: string | undefined): boolean {
  return TERMINAL_TRPC_CODES.includes(code as (typeof TERMINAL_TRPC_CODES)[number]);
}

/** Whether asking the server again can plausibly succeed for this failure. */
export function isRetryableTrpcError(error: unknown): boolean {
  return !isTerminalTrpcCode(readTrpcErrorField(error, 'code'));
}

/** The user-facing state a tRPC call's failure maps to, shared by the screens. */
export type TrpcErrorVariant = 'permission' | 'not-found' | 'server' | 'timeout';

/** The user-facing state a tRPC code alone names; timeout comes from the error itself. */
export type TrpcErrorCodeVariant = Exclude<TrpcErrorVariant, 'timeout'>;

/** The single-error kinds every tRPC failure classifier derives from. */
export type TrpcErrorKind = 'timeout' | 'permission' | 'not-found' | 'terminal' | 'retryable';

/** Maps a tRPC code to the kind that code names. */
function trpcErrorKindForCode(code: string | undefined): Exclude<TrpcErrorKind, 'timeout'> {
  if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED') {
    return 'permission';
  }
  if (code === 'NOT_FOUND') {
    return 'not-found';
  }
  if (isTerminalTrpcCode(code)) {
    return 'terminal';
  }
  return 'retryable';
}

/** Maps a tRPC code to the screen state that code names. */
export function trpcErrorVariantForCode(code: string | undefined): TrpcErrorCodeVariant {
  const kind = trpcErrorKindForCode(code);
  if (kind === 'permission' || kind === 'not-found') {
    return kind;
  }
  return 'server';
}

/**
 * Whether the failure is a control-plane request that ran out of time, in
 * either place it can happen:
 *
 * - The server budgets every mobile control-plane call at 10 s and answers
 *   `INTERNAL_SERVER_ERROR` with {@link CONTROL_PLANE_TIMEOUT_MESSAGE} when the
 *   procedure outlives it. The wire carries only that message, so it is
 *   matched by identity with the constant both sides import.
 * - The app gives the same call `CONTROL_PLANE_DEADLINE_MS` (15 s) and then
 *   abandons it with a `RequestDeadlineError` (lib/trpc.ts). That abort has no
 *   tRPC code at all, and the tRPC link can carry it as the `cause` of the
 *   error the query observes.
 *
 * Neither is a server fault: the request was slow, and the next attempt can
 * succeed. Without this check both read as an unexplained server failure.
 */
export function isControlPlaneTimeout(error: unknown): boolean {
  if (readTrpcErrorField(error, 'message') === CONTROL_PLANE_TIMEOUT_MESSAGE) {
    return true;
  }
  return isRequestDeadlineError(error);
}

/**
 * Classifies one failure from the single shared decision tree: timeout first,
 * then the permission codes (`FORBIDDEN` and every `UNAUTHORIZED`), the removed
 * item, other terminal codes, and finally retryable failures.
 */
export function trpcErrorKind(error: unknown): TrpcErrorKind {
  if (isControlPlaneTimeout(error)) {
    return 'timeout';
  }
  return trpcErrorKindForCode(readTrpcErrorField(error, 'code'));
}

/**
 * Maps a call failure to the state the screen must show. A request that ran
 * out its deadline is a retryable slow-response state: the server may answer
 * the next one, so it must not be reported as a server fault. A terminal code
 * that is not an access outcome (a bad request, an unprocessable payload)
 * stays a server state: it is a contract failure, not a permission one, and no
 * retry is offered for it either (`isTerminalTrpcCode`).
 */
export function trpcErrorVariant(error: unknown): TrpcErrorVariant {
  const kind = trpcErrorKind(error);
  if (kind === 'timeout' || kind === 'permission' || kind === 'not-found') {
    return kind;
  }
  return 'server';
}

/** The serialized tRPC error data, from either the direct or shaped variant. */
function readTrpcErrorData(error: unknown) {
  return readTrpcErrorEnvelopeData(error);
}

/**
 * The server's refusal for an organization without Kilo Encrypt: AI Guardrails
 * is feature-gated per organization, so this `FORBIDDEN` is an expected answer
 * the screen renders as unavailable, not a membership permission loss.
 */
export const GUARDRAILS_UNAVAILABLE_MESSAGE =
  'AI Guardrails is not available for this organization.';

export function isGuardrailsUnavailableRefusal(
  code: string | undefined,
  message: string | undefined
): boolean {
  return code === 'FORBIDDEN' && message === GUARDRAILS_UNAVAILABLE_MESSAGE;
}

/**
 * True when the error is a permission loss: a `FORBIDDEN`, or a procedure-level
 * `UNAUTHORIZED` without the context-level `authRequired` flag (which the
 * unauthorized handler signs the user out on). Permission loss must drop the
 * affected cache, not the session. A blocked-account refusal is a `FORBIDDEN`
 * and therefore also a permission loss here, so it follows the same cache
 * cleanup; `isAccountBlockedTrpcError` separately identifies it for surfaces
 * that explain the block. The guardrails feature-gating refusal is also a
 * `FORBIDDEN` but an expected unavailable state, not a membership denial, so
 * it is exempt. An organization-scoped denial only refreshes the shared
 * organizations list; a denial outside an organization does not.
 */
export function isPermissionDeniedError(error: unknown): boolean {
  const data = readTrpcErrorData(error);
  if (data?.code === 'FORBIDDEN') {
    return !isGuardrailsUnavailableError(error);
  }
  return data?.code === 'UNAUTHORIZED' && data.authRequired !== true;
}

/**
 * True when the server refused a guardrails read only because the organization
 * does not have Kilo Encrypt. The refusal is a feature gate the guardrails
 * screen renders as an unavailable state, not a permission loss: it must not
 * clear the org cache or refresh the membership list, and it is an expected
 * network answer rather than a defect.
 */
export function isGuardrailsUnavailableError(error: unknown): boolean {
  return isGuardrailsUnavailableRefusal(
    readTrpcErrorField(error, 'code'),
    readTrpcErrorField(error, 'message')
  );
}

/**
 * True when the server refused the call because this account is blocked. A
 * blocked account's context-level refusal is a `FORBIDDEN` while the person
 * stays signed in, so the surface that explains it must check this flag before
 * generic permission-loss handling to tell it apart from an ordinary permission
 * denial and from the unauthorized handler's sign-out (which keeps
 * `authRequired`). Because its code is still `FORBIDDEN`,
 * `isPermissionDeniedError` also returns true and the query client applies the
 * same cache cleanup. The formatter publishes `accountBlocked: true` and keeps
 * `authRequired` unset; the wire carries no `cause`, so this flag is the one
 * client-readable signal.
 */
export function isAccountBlockedTrpcError(error: unknown): boolean {
  return readTrpcErrorData(error)?.accountBlocked === true;
}

/**
 * Which of the two blocked-account refusals the server answered with, or null
 * when this error is not one of them (or carries no recognisable reason).
 *
 * The two reasons need different actions, which is why presence alone
 * (`isAccountBlockedTrpcError`) is not enough:
 *
 * - `'account_blocked'` is a property of one account, and support can lift it,
 *   so re-reading the account over the refused session can succeed.
 * - `'email_domain_blocked'` is a property of the account's email domain, so no
 *   retry, sign-out or sign-in changes the answer.
 *
 * The value travels as `data.accountBlockedReason` (or
 * `shape.data.accountBlockedReason`), and is validated through the shared
 * reader so an unknown string reaching an older client reads as no reason at
 * all rather than as a refused type.
 */
export function readAccountBlockedReason(error: unknown): AccountBlockedRefusalReason | null {
  return accountBlockedRefusalReason(readTrpcErrorData(error)?.accountBlockedReason);
}
