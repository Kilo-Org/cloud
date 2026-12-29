import { type Href } from 'expo-router';
import { type TFunction } from 'i18next';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { encodeRouteSegment } from '@/lib/route-params';

type OrganizationsUsageDetails = inferRouterOutputs<MobileRouter>['organizations']['usageDetails'];
type FeatureAdoptionChecks = OrganizationsUsageDetails['getFeatureAdoption']['checks'];

export type FeatureAdoptionCheck = FeatureAdoptionChecks[number];

export type FeatureAdoptionKey = FeatureAdoptionCheck['key'];

type FeatureAdoptionCopyKeys = Readonly<{
  title: string;
  description: string;
  adoptedStatus: string;
  notAdoptedStatus: string;
  adoptedAction: string;
  notAdoptedAction: string;
}>;

/**
 * The catalog keys for each adoption item. The server sends display copy for
 * the web dashboard, so the mobile rows translate by the stable item key
 * instead of rendering those English strings in every language.
 */
const FEATURE_ADOPTION_COPY_KEYS = {
  'source-control-integration': {
    title: 'usage.featureAdoption.items.sourceControl.title',
    description: 'usage.featureAdoption.items.sourceControl.description',
    adoptedStatus: 'common.connected',
    notAdoptedStatus: 'common.notConnected',
    adoptedAction: 'usage.featureAdoption.actions.manageIntegrations',
    notAdoptedAction: 'usage.featureAdoption.actions.connectSourceControl',
  },
  'code-reviewer': {
    title: 'usage.featureAdoption.items.codeReviewer.title',
    description: 'usage.featureAdoption.items.codeReviewer.description',
    adoptedStatus: 'common.enabled',
    notAdoptedStatus: 'usage.featureAdoption.status.notEnabled',
    adoptedAction: 'usage.featureAdoption.actions.reviewSettings',
    notAdoptedAction: 'usage.featureAdoption.actions.enableCodeReviewer',
  },
  'security-agent': {
    title: 'usage.featureAdoption.items.securityAgent.title',
    description: 'usage.featureAdoption.items.securityAgent.description',
    adoptedStatus: 'common.enabled',
    notAdoptedStatus: 'usage.featureAdoption.status.notEnabled',
    adoptedAction: 'usage.featureAdoption.actions.reviewSettings',
    notAdoptedAction: 'usage.featureAdoption.actions.enableSecurityAgent',
  },
  'team-integration': {
    title: 'usage.featureAdoption.items.teamIntegration.title',
    description: 'usage.featureAdoption.items.teamIntegration.description',
    adoptedStatus: 'common.connected',
    notAdoptedStatus: 'common.notConnected',
    adoptedAction: 'usage.featureAdoption.actions.manageIntegrations',
    notAdoptedAction: 'usage.featureAdoption.actions.connectIntegration',
  },
  'cloud-agent-used': {
    title: 'agentChat.instancePicker.cloudAgent',
    description: 'usage.featureAdoption.items.cloudAgent.description',
    adoptedStatus: 'usage.featureAdoption.status.used',
    notAdoptedStatus: 'usage.featureAdoption.status.notUsed',
    adoptedAction: 'usage.featureAdoption.actions.viewCloudAgent',
    notAdoptedAction: 'usage.featureAdoption.actions.startCloudAgent',
  },
} satisfies Record<FeatureAdoptionKey, FeatureAdoptionCopyKeys>;

type FeatureAdoptionRowCopy = Readonly<{
  title: string;
  description: string;
  status: string;
  action: string;
}>;

/**
 * The localized title, description, status and next action for one adoption
 * row, with the action matching whether the feature is adopted.
 */
export function featureAdoptionRowCopy(
  t: TFunction,
  check: Pick<FeatureAdoptionCheck, 'key' | 'adopted'>
): FeatureAdoptionRowCopy {
  const keys = FEATURE_ADOPTION_COPY_KEYS[check.key];
  return {
    title: t(keys.title),
    description: t(keys.description),
    status: t(check.adopted ? keys.adoptedStatus : keys.notAdoptedStatus),
    action: t(check.adopted ? keys.adoptedAction : keys.notAdoptedAction),
  };
}

type FeatureAdoptionProgress = Readonly<{
  adoptedCount: number;
  totalCount: number;
  percent: number;
}>;

/**
 * The checklist of the organization's adopted features, with the count and
 * rounded share the progress card shows. The empty checklist is its own
 * zero-valued state rather than a division by zero.
 */
export function computeFeatureAdoptionProgress(
  checks: readonly Pick<FeatureAdoptionCheck, 'adopted'>[]
): FeatureAdoptionProgress {
  const totalCount = checks.length;
  if (totalCount === 0) {
    return { adoptedCount: 0, totalCount: 0, percent: 0 };
  }
  let adoptedCount = 0;
  for (const check of checks) {
    if (check.adopted) {
      adoptedCount += 1;
    }
  }
  return {
    adoptedCount,
    totalCount,
    percent: Math.round((adoptedCount / totalCount) * 100),
  };
}

/**
 * The native destination for each adoption checklist row. The web's action
 * URLs are not reachable inside the app; every feature has its own screen.
 */
export function featureAdoptionHref(key: FeatureAdoptionKey, organizationId: string): Href {
  if (key === 'source-control-integration' || key === 'team-integration') {
    const integrations = '/(app)/(tabs)/(3_profile)/integrations';
    return `${integrations}?org=${encodeURIComponent(organizationId)}` as Href;
  }
  if (key === 'code-reviewer') {
    return `/(app)/code-reviewer/${encodeRouteSegment(organizationId)}` as Href;
  }
  if (key === 'security-agent') {
    return `/(app)/security-agent/${encodeRouteSegment(organizationId)}/settings` as Href;
  }
  return `/(app)/agent-chat/new?organizationId=${encodeURIComponent(organizationId)}` as Href;
}
