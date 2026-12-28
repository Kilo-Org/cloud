import { describe, expect, it } from '@jest/globals';
import {
  UPSTREAM_ACCOUNT_ERROR_CODES,
  UPSTREAM_AUTH_ERROR_CODES,
  UPSTREAM_CHATGPT_BUSINESS_USAGE_LIMIT_CODE,
  UPSTREAM_CHATGPT_SHARING_LIMIT_CODES,
  UPSTREAM_CHATGPT_USAGE_LIMIT_MARKERS,
  UPSTREAM_CLAUDE_BILLING_REFUSAL_CODES,
  UPSTREAM_ERROR_CODES,
  UPSTREAM_MESSAGES_ACCOUNT_ERROR_TYPES,
  UPSTREAM_MESSAGES_ADMISSION_ERROR_TYPES,
  UPSTREAM_MESSAGES_AUTH_ERROR_TYPES,
  UPSTREAM_MESSAGES_SPEND_LIMIT_CODES,
  UPSTREAM_OPENAI_ADMISSION_CODES,
  UPSTREAM_RATE_LIMIT_CODES,
  UPSTREAM_ROUTER_ADMISSION_CODES,
  isUpstreamAccountError,
  isUpstreamAuthErrorCode,
  isUpstreamRateLimitCode,
  isUpstreamStreamRateLimitError,
} from './upstream-error-codes';

describe('upstream error-code taxonomy', () => {
  it('keeps the auth and account-code sets exact', () => {
    expect([...UPSTREAM_AUTH_ERROR_CODES].sort()).toEqual([
      'authentication_error',
      'invalid_api_key',
    ]);
    expect([...UPSTREAM_ACCOUNT_ERROR_CODES].sort()).toEqual([
      'authentication_error',
      'billing_error',
      'billing_hard_limit_reached',
      'insufficient_quota',
      'invalid_api_key',
      'permission_error',
    ]);
  });

  it('derives admission codes from the shared auth and account tuples', () => {
    expect(UPSTREAM_OPENAI_ADMISSION_CODES).toEqual(
      expect.arrayContaining([
        UPSTREAM_ERROR_CODES.authenticationError,
        UPSTREAM_ERROR_CODES.invalidApiKey,
      ])
    );
    const openAiAdmissionCodes: readonly string[] = UPSTREAM_OPENAI_ADMISSION_CODES;
    expect(openAiAdmissionCodes).not.toContain(UPSTREAM_ERROR_CODES.permissionError);
    expect(UPSTREAM_ROUTER_ADMISSION_CODES).toEqual([401, 402, 429, '401', '402', '429']);
    expect(UPSTREAM_MESSAGES_AUTH_ERROR_TYPES).toEqual([
      'authentication_error',
      'overloaded_error',
    ]);
    expect(UPSTREAM_MESSAGES_ACCOUNT_ERROR_TYPES).toEqual(['billing_error', 'rate_limit_error']);
    const messagesAdmissionTypes: readonly string[] = UPSTREAM_MESSAGES_ADMISSION_ERROR_TYPES;
    expect(messagesAdmissionTypes).not.toContain('permission_error');
    expect(UPSTREAM_MESSAGES_SPEND_LIMIT_CODES).toEqual([
      'contract_spend_limit_reached',
      'enforced_spend_limit_reached',
      'ramp_limit_exceeded',
    ]);
  });

  it('preserves ChatGPT and Claude billing code values', () => {
    expect(UPSTREAM_CHATGPT_BUSINESS_USAGE_LIMIT_CODE).toBe(
      'subscription_sharing_workplace_individual_usage_limit_exceeded'
    );
    expect([...UPSTREAM_CHATGPT_SHARING_LIMIT_CODES]).toEqual([
      'subscription_sharing_usage_limit_exceeded',
      'subscription_sharing_workplace_individual_usage_limit_exceeded',
    ]);
    expect([...UPSTREAM_CHATGPT_USAGE_LIMIT_MARKERS]).toEqual([
      'usage_limit_reached',
      'insufficient_quota',
      'subscription_sharing_usage_limit_exceeded',
      'subscription_sharing_workplace_individual_usage_limit_exceeded',
    ]);
    expect(UPSTREAM_CLAUDE_BILLING_REFUSAL_CODES).toEqual({
      spendingLimit: 'linked_organization_spend_limit_reached',
      billingUnavailable: 'linked_organization_billing_unavailable',
      notBillable: 'user_profile_not_billable',
      notAuthorized: 'user_profile_billing_not_authorized',
      forbiddenWithoutCode: 'permission_error',
      paymentRequiredWithoutCode: 'billing_error',
    });
  });

  it('classifies auth error codes through the shared auth tuple', () => {
    expect(isUpstreamAuthErrorCode(UPSTREAM_ERROR_CODES.authenticationError)).toBe(true);
    expect(isUpstreamAuthErrorCode('invalid_api_key')).toBe(true);
    expect(isUpstreamAuthErrorCode('permission_error')).toBe(false);
  });
});

describe('isUpstreamAccountError', () => {
  it.each([
    { code: 401 },
    { code: 402 },
    { code: 403 },
    { code: '401' },
    { code: '402' },
    { code: '403' },
    { code: 'authentication_error' },
    { type: 'permission_error' },
    { error_type: 'billing_error' },
    { code: 'invalid_api_key' },
    { type: 'insufficient_quota' },
    { error_type: 'billing_hard_limit_reached' },
    { metadata: { error_type: 'authentication_error' } },
  ])('classifies %p as an account error', error => {
    expect(isUpstreamAccountError(error)).toBe(true);
  });

  it.each([
    { code: 'rate_limit_exceeded' },
    { code: 429 },
    { type: 'rate_limit_error' },
    { error_type: 'RESOURCE_EXHAUSTED' },
    { code: 'server_error', type: 'invalid_request_error' },
    {},
  ])('does not classify %p as an account error', error => {
    expect(isUpstreamAccountError(error)).toBe(false);
  });
});

describe('stream rate limits', () => {
  it('matches every rate-limit status and code', () => {
    expect([...UPSTREAM_RATE_LIMIT_CODES]).toEqual([
      'rate_limit_exceeded',
      'rate_limit_error',
      'RESOURCE_EXHAUSTED',
    ]);
    for (const value of [
      429,
      '429',
      'rate_limit_exceeded',
      'rate_limit_error',
      'RESOURCE_EXHAUSTED',
    ]) {
      expect(isUpstreamRateLimitCode(value)).toBe(true);
    }
    for (const value of [401, '403', 'authentication_error', 'overloaded_error', undefined]) {
      expect(isUpstreamRateLimitCode(value)).toBe(false);
    }
  });

  it.each([
    { code: 429 },
    { code: '429' },
    { code: 'rate_limit_exceeded' },
    { type: 'rate_limit_error' },
    { status: 'RESOURCE_EXHAUSTED' },
    { status: 429 },
    { error_type: 'rate_limit_exceeded' },
  ])('detects a stream rate-limit error on %p', error => {
    expect(isUpstreamStreamRateLimitError(error)).toBe(true);
  });

  it.each([
    null,
    'rate_limit_exceeded',
    { code: 500 },
    { code: 'authentication_error' },
    { code: 'server_error', type: 'server_error', status: 500 },
  ])('does not treat %p as a stream rate limit', error => {
    expect(isUpstreamStreamRateLimitError(error)).toBe(false);
  });
});
