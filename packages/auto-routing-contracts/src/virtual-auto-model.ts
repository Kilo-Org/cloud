import { KILO_AUTO_MODEL_NAMESPACE_PREFIX } from '@kilocode/app-shared/organizations/model-access';

/**
 * The namespace reserved for models the platform routes itself. A model named in this namespace
 * is not a concrete model, so it can never be a routing pool entry, a `measuredAs` target, or a
 * denied candidate.
 *
 * Re-exported from the canonical definition in `@kilocode/app-shared`.
 */
export { KILO_AUTO_MODEL_NAMESPACE_PREFIX };

/** True when `model` names the reserved auto-model namespace, for any spelling of the prefix. */
export function isVirtualAutoModelId(model: string): boolean {
  return model.trim().toLowerCase().startsWith(KILO_AUTO_MODEL_NAMESPACE_PREFIX);
}
