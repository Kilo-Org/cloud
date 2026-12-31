import { describe, expect, it } from '@jest/globals';

import {
  buildOrganizationServiceAccountUserValues,
  computeProviderSpecificHash,
  computeVercelDownstreamSafetyIdentifier,
  organizationServiceAccountsLockKey,
  VERCEL_PROVIDER_HASH_PEPPER,
} from './organization-service-account';

describe('organizationServiceAccountsLockKey', () => {
  it('lowercases mixed-case organization IDs so equivalent IDs share one lock key', () => {
    const mixedCase = '00000000-0000-4000-8000-00000000000A';
    const lowerCase = mixedCase.toLowerCase();

    expect(organizationServiceAccountsLockKey(mixedCase)).toBe(`org_service_accounts:${lowerCase}`);
    expect(organizationServiceAccountsLockKey(mixedCase)).toBe(
      organizationServiceAccountsLockKey(lowerCase)
    );
    expect(organizationServiceAccountsLockKey(mixedCase)).not.toContain('00000000000A');
  });
});

describe('Vercel downstream safety identifiers', () => {
  it('pins the Vercel hash pepper so persisted identifiers do not drift', () => {
    expect(VERCEL_PROVIDER_HASH_PEPPER).toBe('vercel');
  });

  it('pins computeVercelDownstreamSafetyIdentifier to the canonical SHA-256 base64 digest', () => {
    const userId = 'user-123';
    const expected = 'fUasXHImPAmdit8nPyL7rzpKzEAKKZScuxV20vq4Jcs=';

    expect(computeVercelDownstreamSafetyIdentifier(userId)).toBe(expected);
    expect(computeProviderSpecificHash(userId, VERCEL_PROVIDER_HASH_PEPPER)).toBe(expected);
  });

  it('sets vercel_downstream_safety_identifier from the canonical Vercel hash', () => {
    const kiloUserId = 'user-123';
    const values = buildOrganizationServiceAccountUserValues({
      kiloUserId,
      email: 'service-account@example.com',
      googleUserName: 'Service Account',
      apiTokenPepper: 'fixed-pepper',
    });

    expect(values.vercel_downstream_safety_identifier).toBe(
      computeVercelDownstreamSafetyIdentifier(kiloUserId)
    );
  });
});
