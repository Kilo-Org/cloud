import { NextResponse } from 'next/server';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

// Kilo clients show a sign-up prompt for this code and do not retry the request.
const PROMOTION_MODEL_LIMIT_REACHED = 'PROMOTION_MODEL_LIMIT_REACHED';

// The free-model limits use hour-long windows, so an immediate client retry
// only spends more of the caller's allowance. Kilo CLI v2 and the OpenAI SDKs
// honor this header.
const DO_NOT_RETRY_HEADERS = { 'x-should-retry': 'false' };

export const MODEL_DATA_CONSENT_REQUIRED = 'MODEL_DATA_CONSENT_REQUIRED';

/**
 * Status 400 and `x-should-retry: false` keep Kilo clients from retrying, and unlike 401 or 403
 * they do not offer to sign in again. Current clients only show `error.message`, so it carries the
 * link; `metadata` is for clients that render the consent as an action.
 */
export function modelDataConsentRequiredResponse(params: {
  modelId: string;
  displayName: string;
  consentUrl: string;
}) {
  const message = `${params.displayName} requires you to accept its data terms before you can use it. Review and accept them at ${params.consentUrl} and then send your message again.`;
  return NextResponse.json(
    {
      error: {
        code: MODEL_DATA_CONSENT_REQUIRED,
        message,
        metadata: { modelId: params.modelId, consentUrl: params.consentUrl },
      },
      error_type: ProxyErrorType.model_data_consent_required,
      message,
    },
    { status: 400, headers: DO_NOT_RETRY_HEADERS }
  );
}

/** An organization bot key proves the organization, not a person who could accept the terms. */
export function modelDataConsentBotRefusedResponse(displayName: string) {
  const message = `${displayName} is only available to users who accepted its data terms themselves, so organization bot keys cannot use it.`;
  return NextResponse.json(
    {
      error: { message },
      error_type: ProxyErrorType.model_data_consent_required,
      message,
    },
    { status: 400, headers: DO_NOT_RETRY_HEADERS }
  );
}

export function gatewayAccountRateLimitResponse() {
  return NextResponse.json(
    {
      error: 'Rate limit exceeded',
      error_type: ProxyErrorType.rate_limit_exceeded,
      message: 'Too many requests. Please try again later.',
    },
    { status: 429 }
  );
}

export function anonymousFreeModelLimitResponse() {
  const message =
    'Sign up for free to continue and explore 500 other models. ' +
    'Takes 2 minutes, no credit card required. Or come back later.';
  return NextResponse.json(
    {
      error: { code: PROMOTION_MODEL_LIMIT_REACHED, message },
      error_type: ProxyErrorType.rate_limit_exceeded,
      message,
    },
    { status: 429, headers: DO_NOT_RETRY_HEADERS }
  );
}

export function accountFreeModelLimitResponse() {
  const message =
    'Free model usage limit reached. Please try again later, or switch to a paid model or your own API key.';
  return NextResponse.json(
    {
      error: 'Rate limit exceeded',
      error_type: ProxyErrorType.rate_limit_exceeded,
      message,
      // A machine-readable marker that this 429 is the account's free-model
      // allowance, not a transient per-minute rate limit. The agent runtime
      // reads it to classify a confirmed account quota; every other 429 stays
      // unattributed. Additive field: clients ignore what they do not know.
      account_quota: true,
    },
    { status: 429, headers: DO_NOT_RETRY_HEADERS }
  );
}
