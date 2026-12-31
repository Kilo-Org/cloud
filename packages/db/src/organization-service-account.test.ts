import { createHash } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import {
  VERCEL_PROVIDER_HASH_PEPPER,
  computeVercelDownstreamSafetyIdentifier,
  organizationServiceAccountsLockKey,
} from './organization-service-account';

describe('organization-service-account', () => {
  it('canonicalizes organization IDs to lowercase for advisory locking', () => {
    const lowerCase = '00000000-0000-4000-8000-00000000abcd';
    const upperCase = lowerCase.toUpperCase();

    expect(organizationServiceAccountsLockKey(upperCase)).toBe(`org_service_accounts:${lowerCase}`);
    expect(organizationServiceAccountsLockKey(upperCase)).toBe(
      organizationServiceAccountsLockKey(lowerCase)
    );
  });

  it('pins the Vercel provider hash constant', () => {
    expect(VERCEL_PROVIDER_HASH_PEPPER).toBe('vercel');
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
});
