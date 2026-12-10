import { ai_gateway_config } from '@kilocode/db/schema';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import {
  DEFAULT_ORGANIZATION_FEATURES,
  GatewayOrganizationFeaturesConfigSchema,
  type OrganizationFeature,
  type OrganizationFeatures,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  selectGatewayConfigRow,
  type GatewayConfigRowDb,
} from '@kilocode/web-shared/lib/ai-gateway/select-gateway-config-row';

export async function readOrganizationFeatures(
  fromDb: GatewayConfigRowDb
): Promise<OrganizationFeatures> {
  const config = await selectGatewayConfigRow(fromDb, ai_gateway_config.config);
  if (config === undefined) return DEFAULT_ORGANIZATION_FEATURES;
  return GatewayOrganizationFeaturesConfigSchema.parse(config).organization_features;
}

export function isOrganizationFeatureEnabled(
  features: OrganizationFeatures,
  feature: OrganizationFeature,
  organizationId: string | null | undefined
): boolean {
  return !!organizationId && features[feature].includes(organizationId.toLowerCase());
}

/**
 * The features read failed before any successful fetch, so the value the
 * cache served is the all-disabled default rather than an authoritative
 * answer. Callers gating a stored restriction on a feature must fail closed
 * on this instead of treating the organization as unrestricted.
 */
export class OrganizationFeaturesUnavailableError extends Error {
  constructor() {
    super('Organization features are temporarily unavailable');
    this.name = 'OrganizationFeaturesUnavailableError';
  }
}

let servedDefaultAfterColdFailure = false;
let lastRefreshFailed = false;

/** Whether the last features value came from a cold read failure's default. */
export function organizationFeaturesServedColdDefault(): boolean {
  return servedDefaultAfterColdFailure;
}

/**
 * Whether the latest refresh failed, so the served features may be a stale
 * last-known-good value. A stale negative must not lift a restriction the
 * organization enabled since the last successful read.
 */
export function organizationFeaturesRefreshFailed(): boolean {
  return lastRefreshFailed;
}

/** The organization features for the gateway hot path, cached for one minute. */
export const getRuntimeOrganizationFeatures = createCachedFetch<OrganizationFeatures>(
  async () => {
    const features = await readOrganizationFeatures(readDb);
    servedDefaultAfterColdFailure = false;
    lastRefreshFailed = false;
    return features;
  },
  60_000,
  DEFAULT_ORGANIZATION_FEATURES,
  {
    name: 'runtimeOrganizationFeatures',
    onRefreshFailure: info => {
      lastRefreshFailed = true;
      if (info.served === 'default') servedDefaultAfterColdFailure = true;
    },
  }
);
