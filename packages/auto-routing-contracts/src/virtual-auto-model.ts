import {
  KILO_AUTO_MODEL_NAMESPACE_PREFIX,
  LATEST_ALIAS_PREFIX,
} from '@kilocode/app-shared/organizations/model-access';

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

/** An alias is a `~` model id whose target moves. */
export const ALIAS_MODEL_PREFIX = LATEST_ALIAS_PREFIX;

/** Client-prefixed candidate model strings (`client:<provider>/<model>`). */
export const CLIENT_CANDIDATE_PREFIX = 'client:';

/**
 * True when `model` names a concrete platform model: not an alias, not a client-prefixed candidate,
 * and not a reserved virtual auto-model.
 */
export function isConcreteModelId(model: string): boolean {
  return (
    !model.startsWith(ALIAS_MODEL_PREFIX) &&
    !model.startsWith(CLIENT_CANDIDATE_PREFIX) &&
    !isVirtualAutoModelId(model)
  );
}
