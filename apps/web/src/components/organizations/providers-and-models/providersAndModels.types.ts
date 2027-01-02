import type { NormalizedProvider, OrganizationDataRegion } from '@kilocode/db/schema-types';

export type ModelRow = {
  modelId: string;
  modelName: string;
  providerSlugs: string[];
  preferredIndex: number | undefined;
};

/** What holds for a model across its enabled providers (see `buildModelRoutePolicies`). */
export type ModelRoutePolicy = {
  noTraining: boolean;
  zdr: boolean;
  safetyRetention: boolean;
  openRouterRequired: boolean;
  /** Every enabled provider only serves the organization's own keys. */
  byokRequired: boolean;
  /** An enabled provider serves the model with neither OpenRouter nor the organization's own key. */
  hasUnrestrictedRoute: boolean;
  /** Regions where at least one enabled provider can serve requests paid with Kilo credits. */
  inferenceRegions: OrganizationDataRegion[];
  byokDescription?: string;
};

export type ProviderRow = {
  providerSlug: string;
  providerDisplayName: string;
  providerIcon?: NormalizedProvider['icon'];
  modelCount: number;
  noTraining: boolean;
  zdr: boolean;
  /** At least one model allows retention for abuse monitoring. */
  safetyRetention?: boolean;
  headquarters?: string;
  /** Kilo never routes to this provider; it only serves the organization's own keys. */
  byokOnly?: boolean;
  /** Rules make each of the provider's models BYOK only (see `IsKiloByokOnlyOffering`). */
  allModelsByokOnly?: boolean;
  /** Every model of the provider requires OpenRouter. */
  openRouterRequired?: boolean;
  /** At least one model needs neither OpenRouter nor the organization's own key. */
  hasUnrestrictedRoute?: boolean;
};

export type OfferingPricing = {
  promptPrice: string;
  completionPrice: string;
};

/**
 * Prices for inference pinned to a region, for the regions where Vercel reports one.
 * `surchargePercent` is relative to the global price shown.
 */
export type OfferingRegionalPrices = Partial<
  Record<OrganizationDataRegion, OfferingPricing & { surchargePercent: number }>
>;

export type ProviderOffering = OfferingPricing & {
  openRouterRequired: boolean;
  providerSlug: string;
  providerDisplayName: string;
  providerIcon?: NormalizedProvider['icon'];
  noTraining: boolean;
  zdr: boolean;
  safetyRetention: boolean;
  byokOnly?: boolean;
  /** Why the offering is BYOK only, when the provider itself is not (see `IsKiloByokOnlyOffering`). */
  byokOnlyDescription?: string;
  /** The regions where inference can be pinned for this model and provider. */
  inferenceRegions: OrganizationDataRegion[];
  regionalPrices?: OfferingRegionalPrices;
};

export type ProviderModelRow = OfferingPricing & {
  /** Rules make this offering BYOK only (see `IsKiloByokOnlyOffering`). */
  kiloByokOnly: boolean;
  openRouterRequired: boolean;
  inferenceRegions: OrganizationDataRegion[];
  regionalPrices?: OfferingRegionalPrices;
  /** The base model ID, which policy applies to. Rows for variants of one model share it. */
  modelId: string;
  /** The exact ID the offering is served as, such as `vendor/model:free`. */
  variantId: string;
  modelName: string;
  preferredIndex: number | undefined;
  noTraining: boolean;
  zdr: boolean;
  safetyRetention: boolean;
};
