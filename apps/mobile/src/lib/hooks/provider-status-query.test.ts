import { describe, expect, it } from 'vitest';

import { PERSONAL_SCOPE } from '@/lib/code-reviewer-config';

import { providerStatusOrganizationId } from './provider-status-query';

describe('providerStatusOrganizationId', () => {
  it('returns null for null, undefined, blank, and personal scopes', () => {
    expect(providerStatusOrganizationId(null)).toBeNull();
    expect(providerStatusOrganizationId(undefined)).toBeNull();
    expect(providerStatusOrganizationId('')).toBeNull();
    expect(providerStatusOrganizationId('   ')).toBeNull();
    expect(providerStatusOrganizationId(` ${PERSONAL_SCOPE} `)).toBeNull();
    expect(providerStatusOrganizationId(PERSONAL_SCOPE)).toBeNull();
  });

  it('returns trimmed organization ids for non-blank scopes', () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    expect(providerStatusOrganizationId(organizationId)).toBe(organizationId);
    expect(providerStatusOrganizationId(`  ${organizationId}  `)).toBe(organizationId);
  });
});
