/**
 * Shared model utilities that can be used on both client and server.
 * Keep this file free of server-only dependencies.
 */

import type { OpenRouterModel } from '@kilocode/db/schema-types';

export {
  KILO_AUTO_MODEL_PREFIX,
  KILOCODE_KILO_PROVIDER_PREFIX,
  KILOCLAW_KILO_PROVIDER_PREFIX,
  normalizeModelId,
} from '@kilocode/app-shared/organizations/model-access';

/** OpenRouter's free router, free variants, and stealth models. */
export function isOpenRouterFreeModelId(model: string): boolean {
  return model === 'openrouter/free' || model.endsWith(':free') || model.startsWith('stealth/');
}

/**
 * The exact gateway model id a snapshot entry is served as. Snapshot slugs are
 * unsuffixed; the provider's endpoint carries the variant (`standard`, `free`),
 * which the gateway exposes as `<slug>:<variant>` for anything but `standard`.
 */
export function getSnapshotModelVariantId(model: OpenRouterModel): string {
  const variant = model.endpoint?.variant;
  return variant && variant !== 'standard' ? `${model.slug}:${variant}` : model.slug;
}
