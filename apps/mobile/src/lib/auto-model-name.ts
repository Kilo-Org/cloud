import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';

import { i18n } from '@/i18n';

import { resolveCatalogModelName } from './model-display-name';
import { stripModelPrefix } from './model-id';

/**
 * Kilo's own Auto models arrive from the gateway catalogue with an English
 * display name ("Auto Efficient") that no catalog translates, and the model
 * chip renders them beside localized controls. Resolve the label from the
 * catalogue by model id; any other model (a third party's, or a tier added
 * after this list) keeps the name the catalogue gave it.
 */
const AUTO_MODEL_NAME_KEYS_BY_TIER = {
  frontier: 'models.auto.frontier',
  balanced: 'models.auto.balanced',
  efficient: 'models.auto.efficient',
  free: 'models.auto.free',
  small: 'models.auto.small',
  organization: 'models.auto.organization',
} as const satisfies Record<keyof typeof KILO_AUTO_MODEL_TIERS, string>;

const AUTO_MODEL_NAME_KEYS: Readonly<Record<string, string>> = Object.fromEntries(
  (Object.keys(AUTO_MODEL_NAME_KEYS_BY_TIER) as (keyof typeof KILO_AUTO_MODEL_TIERS)[]).map(
    tier => [KILO_AUTO_MODEL_TIERS[tier].id, AUTO_MODEL_NAME_KEYS_BY_TIER[tier]]
  )
);

/** Looks up a possibly-unknown key in a literal dictionary without widening its type. */
function lookup<V>(dictionary: Readonly<Record<string, V>>, key: string): V | undefined {
  return (dictionary as Readonly<Record<string, V | undefined>>)[key];
}

/**
 * The label for a model id: its localized Auto-model name, or `fallbackName`
 * (the catalogue's own name) for every model the catalogue does not name.
 * Provider-prefixed ids resolve to the same catalog labels.
 */
export function autoModelLabel(id: string, fallbackName: string): string {
  const key =
    lookup(AUTO_MODEL_NAME_KEYS, id) ?? lookup(AUTO_MODEL_NAME_KEYS, stripModelPrefix(id));
  return key ? i18n.t(key) : fallbackName;
}

/**
 * The label for a stored model id from the live catalogue: the localized Auto
 * name when the id is one of Kilo's, else the catalogue's own name, else
 * `fallbackName` — a caller's persisted display name, or the readable reference
 * `resolveCatalogModelName` derives for a model the catalogue no longer carries.
 * Settings rows resolve names through this so a row and the picker that writes
 * it never name the same model differently, and copy never prints a raw id.
 */
export function modelLabelFromCatalogue(
  models: readonly { id: string; name: string }[],
  id: string,
  fallbackName: string = resolveCatalogModelName(id, models)
): string {
  return autoModelLabel(id, models.find(model => model.id === id)?.name ?? fallbackName);
}
