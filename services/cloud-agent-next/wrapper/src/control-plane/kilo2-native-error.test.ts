import { expect, it } from 'bun:test';
import { classifyAssistantFailure } from '../../../src/shared/assistant-failure.js';
import { nativeTurnError } from './kilo2-native-error.js';

const ACCOUNT_QUOTA_MESSAGE = 'The usage limit for this account is reached. Try again later';

// The pinned runtime wraps the provider or gateway HTTP body in
// `response.body`. Our gateway refusal is typed `provider.rate-limit` because
// its body has no FreeUsageLimitError token, so the body is the only evidence.
const GATEWAY_REFUSAL_BODY = JSON.stringify({
  error: 'Rate limit exceeded',
  error_type: 'rate_limit_exceeded',
  message:
    'Free model usage limit reached. Please try again later, or switch to a paid model or your own API key.',
  account_quota: true,
});

const SHARED_PROVIDER_QUOTA_BODY = JSON.stringify({
  error: {
    message: 'You exceeded your current quota, please check your plan and billing details.',
    type: 'insufficient_quota',
    code: 'insufficient_quota',
  },
});

it('classifies the gateway free-model refusal carried in the native response body', () => {
  const translated = nativeTurnError({
    type: 'provider.rate-limit',
    message: 'Rate limit exceeded',
    status: 429,
    response: { body: GATEWAY_REFUSAL_BODY },
  });

  expect(classifyAssistantFailure(translated, 'managed')).toMatchObject({
    reason: 'account_quota_exceeded',
    safeMessage: ACCOUNT_QUOTA_MESSAGE,
  });
});

it('classifies a shared-provider quota code carried in the native response body', () => {
  const translated = nativeTurnError({
    type: 'provider.rate-limit',
    message: 'Rate limit exceeded',
    status: 429,
    response: { body: SHARED_PROVIDER_QUOTA_BODY },
  });

  expect(classifyAssistantFailure(translated, 'managed')).toMatchObject({
    reason: 'account_quota_exceeded',
    safeMessage: ACCOUNT_QUOTA_MESSAGE,
  });
});

it('does not read the gateway marker from a non-429 failure', () => {
  const translated = nativeTurnError({
    type: 'provider.transport',
    message: 'Upstream failed',
    status: 500,
    response: { body: GATEWAY_REFUSAL_BODY },
  });

  expect(classifyAssistantFailure(translated, 'managed').reason).toBe('provider_unavailable');
});

it('does not read the gateway marker with another error_type', () => {
  const translated = nativeTurnError({
    type: 'provider.rate-limit',
    message: 'Rate limit exceeded',
    status: 429,
    response: {
      body: JSON.stringify({ account_quota: true, error_type: 'context_length_exceeded' }),
    },
  });

  expect(classifyAssistantFailure(translated, 'managed').reason).toBe('rate_limited');
});

it('leaves a plain 429 without quota evidence unattributed', () => {
  const translated = nativeTurnError({
    type: 'provider.rate-limit',
    message: 'Rate limit exceeded',
    status: 429,
  });

  expect(classifyAssistantFailure(translated, 'managed')).toMatchObject({
    reason: 'rate_limited',
    safeMessage: 'Assistant request was rate limited',
  });
});

it('does not read a 429 body without a quota marker or code as quota evidence', () => {
  const translated = nativeTurnError({
    type: 'provider.rate-limit',
    message: 'Rate limit exceeded',
    status: 429,
    response: {
      body: JSON.stringify({
        error: { message: 'Too many requests', type: 'rate_limit_exceeded' },
      }),
    },
  });

  expect(classifyAssistantFailure(translated, 'managed').reason).toBe('rate_limited');
});

// A non-retryable BYOK refusal is a 400 whose wording names no reason the
// runtime knows, so it is typed `provider.invalid-request`. Its fixed
// `error_type` in the body is the only ownership evidence the gateway sends.
const BYOK_REFUSAL_TEXT =
  'The ChatGPT connection must be reconnected. Reconnect it. The request was not sent to a model provider.';
const BYOK_REJECTION_MESSAGE =
  'Your provider rejected the request. Check your provider account and settings.';

it('keeps BYOK ownership from a gateway refusal carried in the native response body', () => {
  const translated = nativeTurnError({
    type: 'provider.invalid-request',
    message: BYOK_REFUSAL_TEXT,
    status: 400,
    response: {
      body: JSON.stringify({
        error: BYOK_REFUSAL_TEXT,
        error_type: 'byok_error',
        message: BYOK_REFUSAL_TEXT,
      }),
    },
  });

  expect(classifyAssistantFailure(translated)).toEqual({
    reason: 'invalid_request',
    safeMessage: BYOK_REJECTION_MESSAGE,
    providerOwnership: 'byok',
  });
  // Only the fixed tag travels; the gateway's refusal text does not.
  expect(translated).toMatchObject({ data: { responseBody: '{"error_type":"byok_error"}' } });
  expect(JSON.stringify(translated)).not.toContain(BYOK_REFUSAL_TEXT);
});

it('keeps an unrelated 400 body at the current reason and ownership', () => {
  const translated = nativeTurnError({
    type: 'provider.invalid-request',
    message: 'The provider rejected the request',
    status: 400,
    response: { body: JSON.stringify({ error: 'Unsupported parameter: temperature' }) },
  });

  expect(classifyAssistantFailure(translated)).toEqual({
    reason: 'invalid_request',
    safeMessage: 'Assistant request was invalid',
    providerOwnership: 'unknown',
  });
  expect(JSON.stringify(translated)).not.toContain('responseBody');
});

// A non-BYOK gateway origin tag must not reach the classifier: the status still
// decides, as it did before the BYOK evidence was translated.
it.each(['temporarily_unavailable', 'upstream_disconnect'] as const)(
  'drops a non-BYOK gateway tag %s from the translated error',
  errorType => {
    const translated = nativeTurnError({
      type: 'provider.transport',
      message: 'Upstream failed',
      status: 503,
      response: {
        body: JSON.stringify({ error: 'Gateway failure', error_type: errorType }),
      },
    });

    expect(classifyAssistantFailure(translated, 'managed')).toEqual({
      reason: 'provider_unavailable',
      safeMessage: 'Assistant service is unavailable',
      providerOwnership: 'managed',
    });
    expect(JSON.stringify(translated)).not.toContain('responseBody');
  }
);
