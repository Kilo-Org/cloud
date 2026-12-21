import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import type { ProviderLocations } from './providerLocations';

export type ModelRow = {
  modelId: string;
  modelName: string;
  providerSlugs: string[];
  preferredIndex: number | undefined;
  sourceIndex: number;
  unavailableReason?: string;
};

export type PolicyPillVariant = 'trains' | 'retainsPrompts';

export type ProviderRow = ProviderLocations & {
  providerSlug: string;
  providerDisplayName: string;
  providerIconUrl: string | null;
  modelCount: number;
  trains: boolean;
  retainsPrompts: boolean;
  unavailableReason?: string;
  /** Kilo never routes to this provider; it only serves the organization's own keys. */
  byokOnly?: boolean;
};

export type OfferingPricing = {
  promptPrice: string;
  completionPrice: string;
};

export type ProviderOffering = OfferingPricing &
  ProviderLocations & {
    openRouterRequired: boolean;
    providerSlug: string;
    providerDisplayName: string;
    providerIconUrl: string | null;
    trains: boolean;
    retainsPrompts: boolean;
    safetyRetention: boolean;
    byokOnly?: boolean;
    /** Why the offering is BYOK only, when the provider itself is not (see `IsKiloByokOnlyOffering`). */
    byokOnlyDescription?: string;
    /** The regions where inference can be pinned for this model and provider. */
    inferenceRegions: OrganizationDataRegion[];
  };

export type ProviderModelRow = OfferingPricing & {
  openRouterRequired: boolean;
  inferenceRegions: OrganizationDataRegion[];
  modelId: string;
  modelName: string;
  preferredIndex: number | undefined;
  sourceIndex: number;
  trains: boolean;
  retainsPrompts: boolean;
  safetyRetention: boolean;
};
