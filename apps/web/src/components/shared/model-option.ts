import { findModelVariantKeys, modelNameWithRetirement } from '@kilocode/app-shared/model-variants';

export type ModelOption = {
  id: string; // e.g., "anthropic/claude-sonnet-4.5"
  name: string; // e.g., "Claude Sonnet 4.5"
  /** Exact user-facing ID when `id` is an opaque selection value. */
  displayId?: string;
  /** Optional provider group for provider-aware catalogs. */
  providerGroup?: { id: string; label: string };
  /** Additional user-facing search terms. Opaque selection values stay excluded. */
  searchTerms?: string[];
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  isFree?: boolean;
  mayTrainOnYourPrompts?: boolean;
  hasUserByokAvailable?: boolean;
  showGatewayMetadata?: boolean;
  unavailable?: boolean;
  /** Ordered list of variant key names (e.g., ["none","low","medium","high","max"]) */
  variants?: string[];
  /** Reasoning-control variants only; [] is known default-only, absent is unknown. */
  reasoningVariants?: string[];
  /** CLI catalog identity on remote-session options; Gateway options have none. */
  modelRef?: { providerID: string; modelID: string };
  /** 'legacy-gateway' options keep Gateway favorite identity despite a modelRef. */
  overrideSource?: 'cli-catalog' | 'legacy-gateway';
};

export type CatalogModelOptionInput = {
  readonly id: string;
  readonly name: string;
  readonly retires_on?: string | undefined;
  readonly isFree?: boolean | undefined;
  readonly mayTrainOnYourPrompts?: boolean | undefined;
  readonly hasUserByokAvailable?: boolean | undefined;
  readonly opencode?: Parameters<typeof findModelVariantKeys>[0];
};

/** Single canonical mapping from a gateway catalog entry to a picker option. */
export function catalogModelToOption(model: CatalogModelOptionInput): ModelOption {
  return {
    id: model.id,
    name: modelNameWithRetirement(model),
    isFree: model.isFree,
    mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
    hasUserByokAvailable: model.hasUserByokAvailable,
    variants: findModelVariantKeys(model.opencode, model.id),
  };
}
