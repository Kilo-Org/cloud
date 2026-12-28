import { ai_gateway_config } from '@kilocode/db/schema';
import {
  DEFAULT_ORGANIZATION_FEATURES,
  GatewayOrganizationFeaturesConfigSchema,
  type OrganizationFeature,
  type OrganizationFeatures,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import {
  selectGatewayConfigRow,
  type GatewayConfigRowDb,
} from '@kilocode/web-shared/lib/ai-gateway/select-gateway-config-row';

export function parseOrganizationFeatures(config: unknown): OrganizationFeatures {
  if (config === undefined || config === null) return DEFAULT_ORGANIZATION_FEATURES;
  return GatewayOrganizationFeaturesConfigSchema.parse(config).organization_features;
}

export async function readOrganizationFeatures(
  fromDb: GatewayConfigRowDb
): Promise<OrganizationFeatures> {
  return parseOrganizationFeatures(await selectGatewayConfigRow(fromDb, ai_gateway_config.config));
}

export function isOrganizationFeatureEnabled(
  features: OrganizationFeatures,
  feature: OrganizationFeature,
  organizationId: string | null | undefined
): boolean {
  return !!organizationId && features[feature].includes(organizationId.toLowerCase());
}
