import { describe, expect, it } from 'vitest';

import {
  GATEWAY_CREDIT_REFUSAL_ERROR_TYPES,
  GATEWAY_CREDIT_REFUSAL_STATUS,
  isGatewayCreditRefusal,
  isGatewayCreditRefusalBody,
} from './gateway-credit-refusal';

describe('isGatewayCreditRefusal', () => {
  const creditsBody = {
    error: { message: 'Add credits to continue' },
    error_type: 'usage_limit_exceeded',
  };

  it('names both gateway credit-refusal error types', () => {
    expect(GATEWAY_CREDIT_REFUSAL_ERROR_TYPES).toEqual([
      'usage_limit_exceeded',
      'insufficient_credits',
    ]);
    for (const errorType of GATEWAY_CREDIT_REFUSAL_ERROR_TYPES) {
      expect(
        isGatewayCreditRefusal(
          GATEWAY_CREDIT_REFUSAL_STATUS,
          JSON.stringify({ error_type: errorType })
        )
      ).toBe(true);
    }
  });

  it('matches a parsed body as well as raw text', () => {
    expect(isGatewayCreditRefusal(402, creditsBody)).toBe(true);
    expect(isGatewayCreditRefusalBody(creditsBody)).toBe(true);
  });

  it('rejects other credit-refusal error types and missing error types', () => {
    expect(isGatewayCreditRefusal(402, JSON.stringify({ error_type: 'byok_error' }))).toBe(false);
    expect(isGatewayCreditRefusal(402, JSON.stringify({ error: { message: 'no' } }))).toBe(false);
  });

  it('rejects missing, non-JSON, and non-402 bodies', () => {
    expect(isGatewayCreditRefusal(402, undefined)).toBe(false);
    expect(isGatewayCreditRefusal(402, 'not json')).toBe(false);
    expect(isGatewayCreditRefusal(402, null)).toBe(false);
    expect(
      isGatewayCreditRefusal(418, JSON.stringify({ error_type: 'usage_limit_exceeded' }))
    ).toBe(false);
    expect(
      isGatewayCreditRefusal(undefined, JSON.stringify({ error_type: 'usage_limit_exceeded' }))
    ).toBe(false);
  });
});
