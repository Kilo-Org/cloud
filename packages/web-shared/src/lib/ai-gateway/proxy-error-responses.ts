import { NextResponse } from 'next/server';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

const PAID_MODEL_AUTH_REQUIRED = 'PAID_MODEL_AUTH_REQUIRED';

export function invalidPathResponse() {
  return NextResponse.json(
    {
      error: 'Invalid path',
      error_type: ProxyErrorType.invalid_path,
      message:
        'This endpoint only accepts the paths `/chat/completions`, `/responses`, `/messages`, `/models/<model>:generateContent` and `/models/<model>:streamGenerateContent?alt=sse`, where `/<model>:generateContent` is accepted for a model id with a slash. The Gemini paths are also served under `/api/v1beta`. A path with a second API version such as `/api/v1/v1beta/models/<model>:generateContent` is refused: use the base URL `/api` with the default `v1beta` API version of the SDK, or `/api/v1` with an empty API version.',
    },
    { status: 400 }
  );
}

export function invalidRequestResponse() {
  return NextResponse.json(
    {
      error: 'Invalid request',
      error_type: ProxyErrorType.invalid_request,
      message: 'Could not parse request body. Please ensure it is valid JSON.',
    },
    { status: 400 }
  );
}

export function requestTooLargeResponse() {
  return NextResponse.json(
    {
      error: 'Request too large',
      error_type: ProxyErrorType.invalid_request,
      message: 'The request body is too large. Send a smaller request.',
    },
    { status: 413 }
  );
}

export function invalidGenerateContentBodyResponse() {
  const message =
    'A generateContent request needs `contents` as a list of Content objects, and its parts, system instruction, tools and generation config in the shapes Gemini declares.';
  return NextResponse.json(
    { error: 'Invalid request', error_type: ProxyErrorType.invalid_request, message },
    { status: 400 }
  );
}

export function malformedJsonResponse(parseError: unknown) {
  const detail = parseError instanceof Error ? parseError.message : String(parseError);
  return NextResponse.json(
    {
      error: 'Malformed JSON',
      error_type: ProxyErrorType.invalid_request,
      message: `Request body is not valid JSON: ${detail}`,
    },
    { status: 400 }
  );
}

/**
 * Error code a client matches on to detect a credential it has to replace.
 *
 * It is carried in `error.code` rather than inferred from the status, because
 * the same status also carries the sign-in prompts served to anonymous callers.
 */
export const INVALID_TOKEN_CODE = 'INVALID_TOKEN';

/**
 * Response for a request that presented a credential which failed verification.
 *
 * Such a request must not be answered as an anonymous caller. The caller
 * believes it is authenticated, so downgrading it silently drops the account,
 * its organization, its BYOK keys and its credits, and hides the broken
 * credential from the client that sent it. Fail loudly so the client can
 * re-authenticate.
 */
export function invalidTokenResponse() {
  return NextResponse.json(
    {
      error: {
        code: INVALID_TOKEN_CODE,
        message:
          'Your authentication token is invalid. Please sign in again, or generate a new API key or CLI token if you are authenticating with one.',
      },
      error_type: ProxyErrorType.authentication_required,
    },
    {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
    }
  );
}

export function temporarilyUnavailableResponse() {
  return NextResponse.json(
    {
      error: 'Service Unavailable',
      error_type: ProxyErrorType.temporarily_unavailable,
      message: 'The service is temporarily unavailable. Please try again later.',
    },
    { status: 503 }
  );
}

/**
 * Clients route with OpenRouter's `provider` object. The gateway builds the Vercel
 * `providerOptions` itself, so a client value could bypass provider and region policies.
 */
export function providerOptionsNotSupportedResponse() {
  const error = 'The providerOptions field is not supported. Use provider instead.';
  return NextResponse.json(
    { error, error_type: ProxyErrorType.unsupported_field, message: error },
    { status: 400 }
  );
}

export function paidModelAuthRequiredResponse() {
  return NextResponse.json(
    {
      error: {
        code: PAID_MODEL_AUTH_REQUIRED,
        message: 'You need to sign in to use this model.',
      },
      error_type: ProxyErrorType.paid_model_auth_required,
    },
    { status: 401 }
  );
}

export function cachedContentIsNotSupported() {
  const error = 'The cachedContent field is not supported.';
  return NextResponse.json(
    { error, error_type: ProxyErrorType.unsupported_field, message: error },
    { status: 400 }
  );
}

export function storeAndPreviousResponseIdIsNotSupported() {
  const error = 'The store and previous_response_id fields are not supported.';
  return NextResponse.json(
    { error, error_type: ProxyErrorType.unsupported_field, message: error },
    { status: 400 }
  );
}
