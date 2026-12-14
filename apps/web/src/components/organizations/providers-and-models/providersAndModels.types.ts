import type { OrganizationDataRegion } from '@kilocode/db/schema-types';

export type ModelRow = {
  modelId: string;
  modelName: string;
  providerSlugs: string[];
  preferredIndex: number | undefined;
  sourceIndex: number;
  unavailableReason?: string;
};

export type PolicyPillVariant = 'trains' | 'retainsPrompts';

export type ProviderRow = {
  providerSlug: string;
  providerDisplayName: string;
  providerIconUrl: string | null;
  modelCount: number;
  /** Inference regions available for at least one of the provider's models. */
  vercelInferenceRegions?: OrganizationDataRegion[];
  trains: boolean;
  retainsPrompts: boolean;
  headquarters?: string;
  datacenters?: string[];
  unavailableReason?: string;
  /** Kilo never routes to this provider; it only serves the organization's own keys. */
  byokOnly?: boolean;
};

export type OfferingPricing = {
  promptPrice: string;
  completionPrice: string;
};

export type ProviderOffering = OfferingPricing & {
  providerSlug: string;
  providerDisplayName: string;
  providerIconUrl: string | null;
  trains: boolean;
  retainsPrompts: boolean;
  safetyRetention: boolean;
  byokOnly?: boolean;
  /** Why the offering is BYOK only, when the provider itself is not (see `IsKiloByokOnlyOffering`). */
  byokOnlyDescription?: string;
  /** The regions Vercel AI Gateway can pin the model to at this provider. */
  vercelInferenceRegions: OrganizationDataRegion[];
};

export type ProviderModelRow = OfferingPricing & {
  vercelInferenceRegions: OrganizationDataRegion[];
  modelId: string;
  modelName: string;
  preferredIndex: number | undefined;
  sourceIndex: number;
  trains: boolean;
  retainsPrompts: boolean;
  safetyRetention: boolean;
};
