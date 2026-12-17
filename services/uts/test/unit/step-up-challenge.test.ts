import { UTS_ACR_AAL1, UTS_ACR_AAL2 } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { stepUpRequired } from '../../src/bff/responses';
import { gateRequiredResponse, stepUpChallenge } from '../../src/gates/challenge';

describe('RFC 9470 step-up challenge', () => {
  it('names acr_values and max_age only when the requirement sets them', () => {
    expect(stepUpChallenge('retry', {})).toBe(
      'Bearer error="insufficient_user_authentication", error_description="retry"'
    );
    expect(stepUpChallenge('retry', { acrValues: [UTS_ACR_AAL2, UTS_ACR_AAL1], maxAge: 0 })).toBe(
      'Bearer error="insufficient_user_authentication", error_description="retry", acr_values="urn:kilocode:acr:aal2 urn:kilocode:acr:aal1", max_age="0"'
    );
    expect(stepUpChallenge('retry', { acrValues: [] })).not.toContain('acr_values');
  });

  it('keeps the tier B gate refusal byte-identical: max_age only, no acr_values', async () => {
    const response = gateRequiredResponse();
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      'Bearer error="insufficient_user_authentication", error_description="sign in again or complete a passkey check, then retry within 10 minutes", max_age="600"'
    );
    expect(await response.json()).toEqual({
      error: 'insufficient_user_authentication',
      error_description: 'sign in again or complete a passkey check, then retry within 10 minutes',
    });
  });

  it('asks the staff step-up for a passkey level within its window', async () => {
    const response = stepUpRequired();
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      'Bearer error="insufficient_user_authentication", error_description="this scope needs a passkey check within the last 10 minutes", acr_values="urn:kilocode:acr:aal2", max_age="600"'
    );
    expect(await response.json()).toEqual({
      error: 'insufficient_user_authentication',
      error_description: 'this scope needs a passkey check within the last 10 minutes',
    });
  });
});
