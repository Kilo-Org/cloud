import type { OpenRouterReasoningConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { OpenCodeSettings, Verbosity } from '@kilocode/db/schema-types';
import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import {
  GEMMA_4_26B_A4B_IT_FREE_ID,
  GEMMA_4_26B_A4B_IT_ID,
} from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import {
  customRouterModelId,
  isCustomRouterModelId,
  type AutoRouter,
  type OwnerType,
} from '@kilocode/auto-routing-contracts';

export type AutoModelPricing = {
  prompt: string;
  completion: string;
  input_cache_read?: string;
  input_cache_write?: string;
};

export type AutoModel = {
  id: string;
  name: string;
  description: string;
  context_length: number;
  max_completion_tokens: number;
  pricing: AutoModelPricing;
  supports_images: boolean;
  supports_pdf: boolean;
  opencode_settings: OpenCodeSettings | undefined;
};

export type ResolvedAutoModel = {
  model: string;
  reasoning?: OpenRouterReasoningConfig;
  verbosity?: Verbosity;
};

const UNKNOWN_PRICING: AutoModelPricing = {
  prompt: '-1',
  completion: '-1',
};

export const KILO_AUTO_FRONTIER_MODEL: AutoModel = {
  id: KILO_AUTO_MODEL_TIERS.frontier.id,
  name: KILO_AUTO_MODEL_TIERS.frontier.name,
  description: 'Highest performance and capability for any task.',
  context_length: 1_000_000,
  max_completion_tokens: 128_000,
  pricing: UNKNOWN_PRICING,
  supports_images: true,
  supports_pdf: true,
  opencode_settings: undefined,
};

export const KILO_AUTO_FREE_MODEL: AutoModel = {
  id: KILO_AUTO_MODEL_TIERS.free.id,
  name: KILO_AUTO_MODEL_TIERS.free.name,
  description:
    'Rotates through available free models. Limited capability and no credits required. [Learn more](https://kilo.ai/docs/code-with-ai/agents/auto-model)\n\n**Warning** Prompts may be logged by the upstream provider and used to improve their services. Not suitable for production or sensitive data workloads.',
  context_length: 256_000,
  max_completion_tokens: 32768,
  pricing: {
    prompt: '0',
    completion: '0',
    input_cache_read: '0',
    input_cache_write: '0',
  },
  supports_images: false,
  supports_pdf: false,
  opencode_settings: undefined,
};

export const KILO_AUTO_BALANCED_MODEL: AutoModel = {
  id: KILO_AUTO_MODEL_TIERS.balanced.id,
  name: KILO_AUTO_MODEL_TIERS.balanced.name,
  description: 'Great balance of price and capability.',
  context_length: 1_000_000,
  max_completion_tokens: 65_536,
  pricing: UNKNOWN_PRICING,
  supports_images: true,
  supports_pdf: false,
  opencode_settings: undefined,
};

export const KILO_AUTO_SMALL_MODEL: AutoModel = {
  id: KILO_AUTO_MODEL_TIERS.small.id,
  name: KILO_AUTO_MODEL_TIERS.small.name,
  description: 'Automatically routes your request to a small model.',
  context_length: 262144,
  max_completion_tokens: 32768,
  pricing: {
    prompt: '0.00000005',
    completion: '0.0000004',
    input_cache_read: '0.000000005',
  },
  supports_images: true,
  supports_pdf: false,
  opencode_settings: undefined,
};

export const AUTO_ROUTING_FALLBACK_MODELS = {
  efficient: PRIMARY_DEFAULT_MODEL,
  frontier: '~openai/gpt-terra-latest',
} as const satisfies Record<AutoRouter, string>;

export const AUTO_ROUTING_REGIONAL_FALLBACK_ALIASES = [
  '~openai/gpt-luna-latest',
  '~anthropic/claude-haiku-latest',
] as const;

export const AUTO_SMALL_TARGET_MODELS = {
  // In order of preference: resolution uses the first model the caller admits.
  paid: [GEMMA_4_26B_A4B_IT_ID, '~openai/gpt-luna-latest', '~anthropic/claude-haiku-latest'],
  // Internal-only, Kilo-funded alias of a fixed upstream model (`auto-small-free-model.ts`),
  // unavailable for direct requests.
  free: GEMMA_4_26B_A4B_IT_FREE_ID,
} as const;

export const KILO_AUTO_EFFICIENT_MODEL: AutoModel = {
  ...KILO_AUTO_BALANCED_MODEL,
  id: KILO_AUTO_MODEL_TIERS.efficient.id,
  name: KILO_AUTO_MODEL_TIERS.efficient.name,
  description:
    'Routes each request to the cheapest model that gets the job done, based on continuously benchmarked accuracy and cost.',
};

export const ORG_AUTO_MODEL: AutoModel = {
  ...KILO_AUTO_BALANCED_MODEL,
  id: KILO_AUTO_MODEL_TIERS.organization.id,
  name: KILO_AUTO_MODEL_TIERS.organization.name,
  description: "Routes requests using your organization's mode-specific model settings.",
};

export const AUTO_MODELS = [
  KILO_AUTO_FRONTIER_MODEL,
  KILO_AUTO_BALANCED_MODEL,
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FREE_MODEL,
  KILO_AUTO_SMALL_MODEL,
];

// Auto tiers an organization may route to. `AUTO_MODELS` is the served catalog; the efficient tier
// stays out of organization routes, so its exclusion is named here instead of implied by a copied id list.
const ORGANIZATION_AUTO_ROUTE_EXCLUDED_MODEL_IDS: ReadonlySet<string> = new Set([
  KILO_AUTO_EFFICIENT_MODEL.id,
]);

export const ORGANIZATION_AUTO_TARGET_MODELS: readonly string[] = AUTO_MODELS.map(
  model => model.id
).filter(modelId => !ORGANIZATION_AUTO_ROUTE_EXCLUDED_MODEL_IDS.has(modelId));

// Every auto model this gateway serves, in catalog order: the router-backed models plus the
// organization model, which routes by organization settings and is not a row in AUTO_MODELS.
export const SERVED_AUTO_MODEL_IDS: readonly string[] = [
  ...AUTO_MODELS.map(model => model.id),
  ORG_AUTO_MODEL.id,
];

const isAutoEfficientModel = (id: string | null) =>
  id === KILO_AUTO_EFFICIENT_MODEL.id || id === KILO_AUTO_BALANCED_MODEL.id;

export const autoModelTier = (id: string | null): 'efficient' | 'frontier' | null =>
  id === KILO_AUTO_FRONTIER_MODEL.id ? 'frontier' : isAutoEfficientModel(id) ? 'efficient' : null;

export function customRouterAutoModel(router: {
  scope: OwnerType;
  slug: string;
  name: string;
  baseRouter: AutoRouter;
}): AutoModel {
  const base =
    router.baseRouter === 'frontier' ? KILO_AUTO_FRONTIER_MODEL : KILO_AUTO_EFFICIENT_MODEL;
  return {
    ...base,
    id: customRouterModelId(router.scope, router.slug),
    name: router.name,
    description: `Custom auto router built on ${base.name}. Routes only to the models in its pool.`,
  };
}

/**
 * True when this gateway serves `model` as an auto model: a member of SERVED_AUTO_MODEL_IDS
 * (an exact match on the canonical id) or a custom router id (`kilo-auto/custom/...`).
 *
 * `isVirtualAutoModelId` from @kilocode/auto-routing-contracts answers a different question: it
 * tests the reserved `kilo-auto/` namespace after trimming and lowercasing, so it is true for
 * every auto id, whether or not this gateway serves it. Use it where an auto id must be refused
 * as a concrete model (pool entries, `measuredAs`, denied candidates); use this predicate to
 * decide whether a request names an auto model this gateway can resolve.
 */
export function isKiloAutoModel(model: string) {
  return SERVED_AUTO_MODEL_IDS.includes(model) || isCustomRouterModelId(model);
}
