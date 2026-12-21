import { describe, expect, it } from '@jest/globals';
import type { Organization } from '@kilocode/db/schema';
import { toClientOrganization } from './client-organization';

const organization = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Org',
  plan: 'teams',
  settings: {
    data_collection: 'deny',
    data_region: 'eu',
    disable_openrouter: true,
    disable_new_models: true,
  },
  anthropic_user_profile_id: 'uprof_internal',
  organization_numeric_id: 42,
  sso_domain: 'legacy.example.com',
  stripe_customer_id: 'cus_org',
} as Organization;

describe('toClientOrganization', () => {
  it('drops the internal columns and keeps the rest', () => {
    const clientOrganization = toClientOrganization(organization);

    expect(clientOrganization).not.toHaveProperty('anthropic_user_profile_id');
    expect(clientOrganization).not.toHaveProperty('organization_numeric_id');
    expect(clientOrganization).not.toHaveProperty('sso_domain');
    expect(clientOrganization).toEqual({
      id: organization.id,
      name: 'Org',
      plan: 'teams',
      settings: { data_collection: 'deny' },
      stripe_customer_id: 'cus_org',
      sso_domains: [],
    });
  });

  it('keeps advanced policies for enterprise organizations', () => {
    expect(toClientOrganization({ ...organization, plan: 'enterprise' }).settings).toEqual(
      organization.settings
    );
  });

  it('carries the domains claimed in the SSO domain table', () => {
    const clientOrganization = toClientOrganization(organization, ['example.com']);

    expect(clientOrganization.sso_domains).toEqual(['example.com']);
  });
});
