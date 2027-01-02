/**
 * One classified provider refusal → the router's error state.
 *
 * Every provider surface (the mobile/web provider-review router, the Cloud
 * Agent branch listing, and the manual Code Reviewer job) answers the same
 * refusal class with the same code, so a client that handles one surface
 * handles them all. The provider message is fixed copy that never embeds a
 * token, an instance URL, or a workspace identity.
 */
import 'server-only';

import { TRPCError } from '@trpc/server';
import {
  isNetworkFailure,
  type ProviderApiStatusError,
  type ProviderReviewError,
  type ProviderReviewErrorKind,
} from '@kilocode/app-shared/provider-review';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * Canonical provider HTTP status → review error kind table. Shared by every
 * provider review adapter so a status can never mean different states across
 * providers.
 */
export function classifyProviderHttpStatus(status: number): ProviderReviewErrorKind {
  if (status === 404) return 'not_found';
  if (status === 401) return 'reconnect';
  if (status === 403) return 'forbidden';
  if (status === 409) return 'stale_head';
  if (status === 400 || status === 405 || status === 422) return 'bad_request';
  return 'retryable';
}

/**
 * Canonical credential-broker tRPC error code → review error kind table.
 * Shared by every provider review adapter.
 */
export function classifyProviderTrpcErrorCode(code: TRPCError['code']): ProviderReviewErrorKind {
  switch (code) {
    case 'NOT_FOUND':
      return 'not_found';
    case 'UNAUTHORIZED':
      return 'reconnect';
    case 'SERVICE_UNAVAILABLE':
      return 'retryable';
    default:
      return 'retryable';
  }
}

/**
 * Extract the trailing HTTP status from a transport error message, e.g.
 * `Bitbucket GET request failed: 404`.
 */
export function extractProviderHttpStatus(message: string): number | null {
  const status = message.match(/:\s*(\d{3})\b/);
  return status?.[1] ? Number(status[1]) : null;
}

/**
 * Classify one provider HTTP status with provider-specific fixed copy.
 * Retryable statuses outside 429/5xx (e.g. 418) are not transient and use
 * the provider's unexpected-error copy.
 */
export function classifyProviderStatusError(input: {
  status: number;
  unexpectedMessage: string;
  statusMessages: Record<ProviderReviewErrorKind, string>;
}): { kind: ProviderReviewErrorKind; message: string } {
  const kind = classifyProviderHttpStatus(input.status);
  const transient = input.status === 429 || input.status >= 500;
  const message =
    kind === 'retryable' && !transient ? input.unexpectedMessage : input.statusMessages[kind];
  return { kind, message };
}

/**
 * Classify an arbitrary provider failure into the provider's review error.
 * Handles existing review errors, credential-broker TRPCErrors, provider
 * ApiStatusErrors, trailing HTTP statuses, network failures, and unclassified
 * failures in the shared order.
 */
export function classifyProviderReviewError<E extends ProviderReviewError>(input: {
  error: unknown;
  unexpectedMessage: string;
  serviceUnavailableMessage: string;
  networkFailureMessage: string;
  trpcMessages: Record<ProviderReviewErrorKind, string>;
  isReviewError: (error: unknown) => error is E;
  apiStatusErrorClass: new (status: number, message: string) => ProviderApiStatusError;
  classifyStatus: (status: number) => E;
  createError: (kind: ProviderReviewErrorKind, message: string) => E;
  logPrefix: string;
}): E {
  const { error } = input;
  if (input.isReviewError(error)) return error;
  if (error instanceof TRPCError) {
    const kind = classifyProviderTrpcErrorCode(error.code);
    const message =
      error.code === 'SERVICE_UNAVAILABLE'
        ? input.serviceUnavailableMessage
        : input.trpcMessages[kind];
    return input.createError(kind, message);
  }
  if (error instanceof input.apiStatusErrorClass) {
    return input.classifyStatus(error.status);
  }
  if (error instanceof Error) {
    const status = extractProviderHttpStatus(error.message);
    if (status !== null) {
      return input.classifyStatus(status);
    }
    if (isNetworkFailure(error)) {
      return input.createError('retryable', input.networkFailureMessage);
    }
  }
  logExceptInTest(input.logPrefix, error);
  return input.createError('retryable', input.unexpectedMessage);
}

export function providerReviewErrorToTrpcError(error: ProviderReviewError): TRPCError {
  switch (error.kind) {
    case 'not_found':
      return new TRPCError({ code: 'NOT_FOUND', message: error.message, cause: error });
    case 'forbidden':
      return new TRPCError({ code: 'FORBIDDEN', message: error.message, cause: error });
    case 'reconnect':
      // The provider connection must be re-established; the caller's Kilo
      // access is not the problem. This is the mobile reconnect state.
      return new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message, cause: error });
    case 'stale_head':
      return new TRPCError({ code: 'CONFLICT', message: error.message, cause: error });
    case 'bad_request':
      return new TRPCError({ code: 'BAD_REQUEST', message: error.message, cause: error });
    case 'too_large':
      // The file is outside the review read budget, so no retry helps; the
      // distinct code lets the caller tell it from a malformed request.
      return new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: error.message, cause: error });
    case 'retryable':
      // A provider-side or network failure to retry, never a 500.
      return new TRPCError({ code: 'BAD_GATEWAY', message: error.message, cause: error });
  }
}
