import { organization_sso_domains } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { OrganizationSsoPolicyView } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import { eq } from 'drizzle-orm';

export function toOrganizationSsoPolicyView(
  policy: EffectiveOrganizationSsoPolicy
): OrganizationSsoPolicyView {
  if (policy.status === 'required') {
    return {
      required: true,
      source: policy.source,
      domains: policy.domains,
      configurationError: false,
    };
  }
  return {
    required: false,
    source: null,
    domains: [],
    configurationError: policy.status === 'misconfigured',
  };
}

export async function loadOrganizationSsoView(organizationId: string): Promise<{
  sso_domains: string[];
  effectiveSsoPolicy: OrganizationSsoPolicyView;
}> {
  const [policy, domainRows] = await Promise.all([
    resolveEffectiveOrganizationSsoPolicy(organizationId),
    db
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, organizationId))
      .orderBy(organization_sso_domains.domain),
  ]);
  return {
    sso_domains: domainRows.map(row => row.domain),
    effectiveSsoPolicy: toOrganizationSsoPolicyView(policy),
  };
}
