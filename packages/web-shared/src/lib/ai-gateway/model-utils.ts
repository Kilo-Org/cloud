/**
 * Shared model utilities that can be used on both client and server.
 * Keep this file free of server-only dependencies.
 */

import type { OpenRouterModel } from '@kilocode/db/schema-types';
import { KILOCODE_KILO_PROVIDER_PREFIX } from '@kilocode/app-shared/organizations/model-access';

export {
  KILO_AUTO_MODEL_PREFIX,
  KILOCODE_KILO_PROVIDER_PREFIX,
  KILOCLAW_KILO_PROVIDER_PREFIX,
  normalizeModelId,
} from '@kilocode/app-shared/organizations/model-access';

/**
 * Whether a selected Cloud Agent model is offered by a catalog. Returns
 * `undefined` when there is no selected model or no catalog yet. A `kilo/`
 * gateway-qualified selection matches the bare catalog id it dispatches to.
 */
export function getCloudAgentModelAvailability(
  catalogModels: ReadonlyArray<{ id: string }> | undefined,
  selectedModel: string | undefined
): boolean | undefined {
  const model = selectedModel?.trim();
  if (!model || !catalogModels) return undefined;
  const dispatchedModel = model.startsWith(KILOCODE_KILO_PROVIDER_PREFIX)
    ? model.slice(KILOCODE_KILO_PROVIDER_PREFIX.length)
    : model;
  return catalogModels.some(
    catalogModel => catalogModel.id === model || catalogModel.id === dispatchedModel
  );
}

/**
 * Whether a client's model id can name a model at all. Ids reach logs, metrics and error messages,
 * so an oversized value is refused up front, as is a control or format character or a line
 * separator, which could forge a log line or change how one displays.
 */
export function isWellFormedModelId(model: string): boolean {
  return /^[^\p{C}\p{Zl}\p{Zp}]{1,512}$/u.test(model);
}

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
