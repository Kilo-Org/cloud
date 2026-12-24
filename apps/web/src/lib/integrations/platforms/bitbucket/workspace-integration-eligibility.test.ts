import { describe, expect, it } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import {
  getBitbucketWorkspaceIdentity,
  isEligibleBitbucketWorkspaceIntegration,
} from './workspace-integration-eligibility';

const organizationId = '11111111-1111-4111-8111-111111111111';
const workspaceUuid = '22222222-2222-4222-8222-222222222222';

function integration(overrides: Partial<PlatformIntegration> = {}): PlatformIntegration {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    platform: 'bitbucket',
    integration_type: 'workspace_access_token',
    owned_by_organization_id: organizationId,
    owned_by_user_id: null,
    platform_installation_id: null,
    platform_account_id: workspaceUuid,
    platform_account_login: 'acme',
    integration_status: 'active',
    suspended_at: null,
    auth_invalid_at: null,
    ...overrides,
  } as PlatformIntegration;
}

describe('isEligibleBitbucketWorkspaceIntegration', () => {
  it('accepts an active organization-owned workspace integration', () => {
    expect(isEligibleBitbucketWorkspaceIntegration(integration(), organizationId)).toBe(true);
  });

  it.each([
    { name: 'no integration', value: null },
    { name: 'another organization', value: integration({ owned_by_organization_id: 'other' }) },
    { name: 'a user-owned integration', value: integration({ owned_by_user_id: 'user_1' }) },
    { name: 'another platform', value: integration({ platform: 'github' }) },
    { name: 'another integration type', value: integration({ integration_type: 'oauth' }) },
    {
      name: 'a platform installation binding',
      value: integration({ platform_installation_id: 'installation-1' }),
    },
    { name: 'an inactive integration', value: integration({ integration_status: 'inactive' }) },
    {
      name: 'a suspended integration',
      value: integration({ suspended_at: '2026-06-24T00:00:00.000Z' }),
    },
    {
      name: 'an integration requiring reauthorization',
      value: integration({ auth_invalid_at: '2026-06-24T00:00:00.000Z' }),
    },
  ])('rejects $name', ({ value }) => {
    expect(isEligibleBitbucketWorkspaceIntegration(value, organizationId)).toBe(false);
  });
});

describe('getBitbucketWorkspaceIdentity', () => {
  it('normalizes a braced uppercase UUID and validates the canonical slug', () => {
    expect(
      getBitbucketWorkspaceIdentity(
        integration({
          platform_account_id: `{${workspaceUuid.toUpperCase()}}`,
          platform_account_login: 'acme-1',
        })
      )
    ).toEqual({ uuid: workspaceUuid, slug: 'acme-1' });
  });

  it.each([
    { name: 'a malformed UUID', overrides: { platform_account_id: 'not-a-uuid' } },
    { name: 'an uppercase slug', overrides: { platform_account_login: 'Acme' } },
    { name: 'a leading-punctuation slug', overrides: { platform_account_login: '-acme' } },
    { name: 'an oversized slug', overrides: { platform_account_login: 'a'.repeat(256) } },
    { name: 'a missing slug', overrides: { platform_account_login: null } },
  ])('returns null for $name', ({ overrides }) => {
    expect(getBitbucketWorkspaceIdentity(integration(overrides))).toBeNull();
  });
});
