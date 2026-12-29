import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type Href } from 'expo-router';

import { AGENTS_SESSIONS_HREF } from '@/lib/agents-sessions-route';
import { encodeRouteSegment } from '@/lib/route-params';
import { getSecurityAgentPath } from '@/lib/security-agent';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type FeatureAdoption = RouterOutputs['organizations']['usageDetails']['getFeatureAdoption'];
export type FeatureAdoptionCheck = FeatureAdoption['checks'][number];
export type FeatureAdoptionKey = FeatureAdoptionCheck['key'];

type FeatureAdoptionCheckCopyKeys = Readonly<{
  titleKey: string;
  descriptionKey: string;
  adoptedKey: string;
  notAdoptedKey: string;
}>;

export const FEATURE_ADOPTION_COPY_KEYS = {
  'source-control-integration': {
    titleKey: 'usage.featureAdoption.checks.source-control-integration.title',
    descriptionKey: 'usage.featureAdoption.checks.source-control-integration.description',
    adoptedKey: 'usage.featureAdoption.checks.source-control-integration.adopted',
    notAdoptedKey: 'usage.featureAdoption.checks.source-control-integration.notAdopted',
  },
  'code-reviewer': {
    titleKey: 'usage.featureAdoption.checks.code-reviewer.title',
    descriptionKey: 'usage.featureAdoption.checks.code-reviewer.description',
    adoptedKey: 'usage.featureAdoption.checks.code-reviewer.adopted',
    notAdoptedKey: 'usage.featureAdoption.checks.code-reviewer.notAdopted',
  },
  'security-agent': {
    titleKey: 'usage.featureAdoption.checks.security-agent.title',
    descriptionKey: 'usage.featureAdoption.checks.security-agent.description',
    adoptedKey: 'usage.featureAdoption.checks.security-agent.adopted',
    notAdoptedKey: 'usage.featureAdoption.checks.security-agent.notAdopted',
  },
  'team-integration': {
    titleKey: 'usage.featureAdoption.checks.team-integration.title',
    descriptionKey: 'usage.featureAdoption.checks.team-integration.description',
    adoptedKey: 'usage.featureAdoption.checks.team-integration.adopted',
    notAdoptedKey: 'usage.featureAdoption.checks.team-integration.notAdopted',
  },
  'cloud-agent-used': {
    titleKey: 'usage.featureAdoption.checks.cloud-agent-used.title',
    descriptionKey: 'usage.featureAdoption.checks.cloud-agent-used.description',
    adoptedKey: 'usage.featureAdoption.checks.cloud-agent-used.adopted',
    notAdoptedKey: 'usage.featureAdoption.checks.cloud-agent-used.notAdopted',
  },
} as const satisfies Readonly<Record<FeatureAdoptionKey, FeatureAdoptionCheckCopyKeys>>;

type FeatureAdoptionSummary = Readonly<{
  adoptedCount: number;
  totalCount: number;
  percent: number;
}>;

export function featureAdoptionSummary(
  checks: readonly FeatureAdoptionCheck[]
): FeatureAdoptionSummary {
  const totalCount = checks.length;
  const adoptedCount = checks.filter(check => check.adopted).length;
  return {
    adoptedCount,
    totalCount,
    percent: totalCount === 0 ? 0 : Math.round((adoptedCount / totalCount) * 100),
  };
}

export function resolveFeatureAdoptionDestination(
  key: FeatureAdoptionKey,
  organizationId: string,
  adopted: boolean
): Href {
  switch (key) {
    case 'source-control-integration':
    case 'team-integration': {
      return `/(app)/(tabs)/(3_profile)/integrations?org=${encodeURIComponent(organizationId)}` as Href;
    }
    case 'code-reviewer': {
      return `/(app)/code-reviewer/${encodeRouteSegment(organizationId)}` as Href;
    }
    case 'security-agent': {
      return getSecurityAgentPath(organizationId);
    }
    case 'cloud-agent-used': {
      return adopted ? AGENTS_SESSIONS_HREF : ('/(app)/agent-chat/new' as Href);
    }
    default: {
      const unreachable: never = key;
      return unreachable;
    }
  }
}
