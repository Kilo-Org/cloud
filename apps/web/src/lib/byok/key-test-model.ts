import type { Endpoint } from '@kilocode/db/schema-types';
import type { ByokModel } from '@/lib/byok/types';
import type { DirectByokModel } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import {
  isLatestAliasId,
  type GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

import { isVercelRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';

/** What the choice of a default test model depends on, for a model a key test can call. */
export type KeyTestTraits = {
  /** A current text model, rather than one that is deprecated, an alias, a router or also outputs images. */
  typical: boolean;
  /** Kilo recommends the model. Only set for keys that also serve niche models of many vendors. */
  recommended: boolean;
  /** Input plus output price, or null when the model is free or its price is unknown. */
  price: number | null;
};

function positivePrice(price: number): number | null {
  return price > 0 ? price : null;
}

function lowestPrice(endpoints: readonly Endpoint[]): number | null {
  const prices = endpoints.flatMap(({ pricing }) =>
    pricing ? (positivePrice(Number(pricing.prompt) + Number(pricing.completion)) ?? []) : []
  );
  return prices.length > 0 ? Math.min(...prices) : null;
}

/**
 * The traits of a gateway chat model listed as `modelId` and served by `endpoints`, or undefined when a text prompt cannot
 * test it: image-only models return no text, audio and video models need other request settings,
 * and OpenRouter serves `:batch` variants only through its batch API.
 */
export function gatewayKeyTestTraits(
  model: GatewayModelWithEndpoints,
  {
    modelId,
    endpoints,
    recommended,
  }: {
    /** Differs from `model.id` for Vercel models, which latest aliases resolve to. */
    modelId: string;
    endpoints: readonly Endpoint[];
    recommended: boolean;
  }
): KeyTestTraits | undefined {
  const outputs = model.modalities?.output ?? model.architecture?.output_modalities ?? ['text'];
  const isTestable =
    outputs.includes('text') &&
    outputs.every(output => output === 'text' || output === 'image') &&
    !modelId.endsWith(':batch');
  if (!isTestable) return undefined;
  return {
    typical:
      outputs.length === 1 &&
      !model.deprecated_at &&
      !isLatestAliasId(modelId) &&
      !isVercelRouterModel(model),
    recommended,
    price: lowestPrice(endpoints),
  };
}

export function directKeyTestTraits(model: DirectByokModel, recommended: boolean): KeyTestTraits {
  const rates = model.pricing?.[0];
  return {
    typical: true,
    recommended,
    price: rates ? positivePrice(rates.input + rates.output) : null,
  };
}

function compareKeyTestTraits(a: KeyTestTraits, b: KeyTestTraits): number {
  return (
    Number(b.typical) - Number(a.typical) ||
    Number(b.recommended) - Number(a.recommended) ||
    (a.price ?? Number.MAX_VALUE) - (b.price ?? Number.MAX_VALUE)
  );
}

export type KeyTestCandidate = Omit<ByokModel, 'keyTest'> & { test: KeyTestTraits | undefined };

/**
 * Marks the models a key test can call and the default among them: the cheapest one, which is
 * usually a small and fast model. The first model wins a tie.
 */
export function markKeyTestModels(candidates: readonly KeyTestCandidate[]): ByokModel[] {
  let best: (KeyTestCandidate & { test: KeyTestTraits }) | undefined;
  for (const candidate of candidates) {
    const { test } = candidate;
    if (test && (!best || compareKeyTestTraits(test, best.test) < 0)) {
      best = { ...candidate, test };
    }
  }
  return candidates.map(({ test, ...model }) => ({
    ...model,
    ...(test && { keyTest: model.id === best?.id ? 'default' : 'supported' }),
  }));
}
