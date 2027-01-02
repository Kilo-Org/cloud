import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type Href } from 'expo-router';

import { connectedServicesHref } from '@/lib/profile-navigation';
import { encodeRouteSegment } from '@/lib/route-params';
import { getSecurityAgentPath } from '@/lib/security-agent';

type FeatureAdoptionOutput =
  inferRouterOutputs<MobileRouter>['organizations']['usageDetails']['getFeatureAdoption'];

export type FeatureAdoptionCheck = FeatureAdoptionOutput['checks'][number];
export type FeatureAdoptionKey = FeatureAdoptionCheck['key'];

type FeatureAdoptionSummary = Readonly<{
  adoptedCount: number;
  totalCount: number;
  adoptionPercent: number;
}>;

export function summarizeFeatureAdoption(
  checks: readonly Pick<FeatureAdoptionCheck, 'adopted'>[]
): FeatureAdoptionSummary {
  let adoptedCount = 0;
  for (const check of checks) {
    if (check.adopted) {
      adoptedCount += 1;
    }
  }
  const totalCount = checks.length;
  return {
    adoptedCount,
    totalCount,
    adoptionPercent: totalCount === 0 ? 0 : Math.round((adoptedCount / totalCount) * 100),
  };
}

export function featureAdoptionHref(key: FeatureAdoptionKey, organizationId: string): Href {
  const encodedOrganizationId = encodeRouteSegment(organizationId);
  switch (key) {
    case 'source-control-integration':
    case 'team-integration': {
      return connectedServicesHref(organizationId);
    }
    case 'code-reviewer': {
      return `/(app)/code-reviewer/${encodedOrganizationId}` as Href;
    }
    case 'security-agent': {
      return getSecurityAgentPath(organizationId);
    }
    case 'cloud-agent-used': {
      return '/(app)/(tabs)/(2_agents)' as Href;
    }
    default: {
      const exhaustive: never = key;
      return exhaustive;
    }
  }
}
