import { describe, expect, it } from '@jest/globals';
import {
  canManageOrganization,
  canManageOrganizationBilling,
} from '@kilocode/app-shared/organizations';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  canManageIntegration,
  integrationDetailConfig,
  integrationDetailPlatforms,
  type IntegrationDetailPlatform,
} from '@/lib/integrations/integration-detail-config';

const ORGANIZATION_MANAGED = [PLATFORM.GITHUB, PLATFORM.SLACK, PLATFORM.LINEAR] as const;
const BILLING_MANAGED = [
  PLATFORM.GITLAB,
  PLATFORM.BITBUCKET,
  PLATFORM.DISCORD,
  PLATFORM.DOLTHUB,
] as const;
const ROLES: OrganizationRole[] = ['owner', 'admin', 'billing_manager', 'member'];

describe('integration detail config', () => {
  it('describes every integration platform once', () => {
    expect([...integrationDetailPlatforms].sort()).toEqual([...Object.values(PLATFORM)].sort());
  });

  it('assigns each platform its canonical management scope', () => {
    expect([...ORGANIZATION_MANAGED, ...BILLING_MANAGED].sort()).toEqual(
      [...integrationDetailPlatforms].sort()
    );
    for (const platform of ORGANIZATION_MANAGED) {
      expect(integrationDetailConfig[platform].management).toBe('organization');
    }
    for (const platform of BILLING_MANAGED) {
      expect(integrationDetailConfig[platform].management).toBe('billing');
    }
  });

  it('keeps personal integrations manageable without a role', () => {
    for (const platform of Object.values(PLATFORM)) {
      expect(canManageIntegration(platform, undefined)).toBe(true);
    }
  });

  it('grants organization management only to owner/admin roles', () => {
    const expected: Record<OrganizationRole, boolean> = {
      owner: true,
      admin: true,
      billing_manager: false,
      member: false,
    };

    for (const platform of ORGANIZATION_MANAGED) {
      for (const role of ROLES) {
        expect(canManageIntegration(platform, role)).toBe(expected[role]);
        expect(canManageIntegration(platform, role)).toBe(canManageOrganization(role));
      }
    }
  });

  it('grants billing-scoped management to owner/admin/billing_manager roles', () => {
    const expected: Record<OrganizationRole, boolean> = {
      owner: true,
      admin: true,
      billing_manager: true,
      member: false,
    };

    for (const platform of BILLING_MANAGED) {
      for (const role of ROLES) {
        expect(canManageIntegration(platform, role)).toBe(expected[role]);
        expect(canManageIntegration(platform, role)).toBe(canManageOrganizationBilling(role));
      }
    }
  });

  it('distinguishes organization-only Slack and Linear from billing-managed GitLab and DoltHub', () => {
    const platforms: IntegrationDetailPlatform[] = [
      PLATFORM.SLACK,
      PLATFORM.LINEAR,
      PLATFORM.GITLAB,
      PLATFORM.DOLTHUB,
    ];
    const billingManager = platforms.filter(platform =>
      canManageIntegration(platform, 'billing_manager')
    );
    expect(billingManager).toEqual([PLATFORM.GITLAB, PLATFORM.DOLTHUB]);
  });
});
