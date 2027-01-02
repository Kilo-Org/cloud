import { createHash } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import {
  OPENROUTER_PROVIDER_HASH_PEPPER,
  VERCEL_PROVIDER_HASH_PEPPER,
  buildOrganizationServiceAccountUserValues,
  computeOpenRouterUpstreamSafetyIdentifier,
  computeVercelDownstreamSafetyIdentifier,
  organizationServiceAccountsLockKey,
} from './organization-service-account';
import {
  openRouterUpstreamSafetyIdentifierInput,
  providerSpecificHashInput,
} from './provider-safety-identifier';

describe('organization-service-account', () => {
  it('lowercases mixed-case organization IDs in the advisory lock key', () => {
    const mixedCase = '00000000-0000-4000-8000-00000000FFFF';
    const lowercase = mixedCase.toLowerCase();

    expect(organizationServiceAccountsLockKey(mixedCase)).toBe(`org_service_accounts:${lowercase}`);
    expect(organizationServiceAccountsLockKey(mixedCase)).toBe(
      organizationServiceAccountsLockKey(lowercase)
    );
  });

  it('pins the Vercel safety-identifier pepper to its canonical value', () => {
    expect(VERCEL_PROVIDER_HASH_PEPPER).toBe('vercel');
    expect(VERCEL_PROVIDER_HASH_PEPPER).not.toBe(OPENROUTER_PROVIDER_HASH_PEPPER);
  });

  it('computes the canonical Vercel downstream safety identifier', () => {
    const userId = '00000000-0000-4000-8000-000000000001';
    const expected = createHash('sha256')
      .update('d20250815' + 'vercel' + userId)
      .digest('base64');

    expect(computeVercelDownstreamSafetyIdentifier(userId)).toBe(expected);
    expect(computeVercelDownstreamSafetyIdentifier(userId)).toBe(
      'bQGR0YcDz+30SvRmr1VwMIb6Ks05BNU7hbHobcdjQ0s='
    );
  });

  it('computes the canonical OpenRouter upstream safety identifier', () => {
    const userId = 'synthetic-upstream-user';
    const organizationId = 'synthetic-upstream-org';
    const userHash = createHash('sha256')
      .update('d20250815' + OPENROUTER_PROVIDER_HASH_PEPPER + userId)
      .digest('base64');
    const expected = createHash('sha256')
      .update(`${organizationId}-${userHash}-${userHash}`)
      .digest('hex');

    expect(computeOpenRouterUpstreamSafetyIdentifier(userId, organizationId)).toBe(expected);
  });

  it('composes provider safety-identifier hash inputs from the shared contract', () => {
    expect(providerSpecificHashInput('payload', 'vercel')).toBe('d20250815vercelpayload');
    expect(openRouterUpstreamSafetyIdentifierInput('org', 'hash')).toBe('org-hash-hash');
  });

  it('sets vercel_downstream_safety_identifier when building service-account user values', () => {
    const kiloUserId = '00000000-0000-4000-8000-000000000002';

    const values = buildOrganizationServiceAccountUserValues({
      kiloUserId,
      email: 'service-account@example.test',
      googleUserName: 'Service Account',
      apiTokenPepper: 'test-pepper',
    });

    expect(values.vercel_downstream_safety_identifier).toBe(
      computeVercelDownstreamSafetyIdentifier(kiloUserId)
    );
  });
});
