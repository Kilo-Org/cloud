import type { Organization } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';

/*
 * An enterprise organization's model access is enforced from `model_allow_list`: a model that
 * model policy covers is admitted at the organization level only when its normalized id is on the
 * list. The list is authoritative whatever `disable_new_models` says. The legacy deny list also
 * records previously seen IDs so a pending catalog addition is distinguishable from a deliberate
 * restriction. It does not override an initialized allow list for a model decision. The provider
 * sync and the settings router maintain the list; see
 * `apps/web/src/lib/organizations/model-allow-list.ts`.
 * Public custom LLMs are covered like any other catalog model, so one is admitted only once the
 * snapshot lists it and the sync has added it, even though it pins its own providers.
 */

/** An empty array is initialized and admits no models on the organization baseline. */
export function readModelAllowList(settings: OrganizationSettings): readonly string[] | undefined {
  return Array.isArray(settings.model_allow_list) ? settings.model_allow_list : undefined;
}

/**
 * Whether the organization has restricted models or providers, not whether a particular model
 * can run. A new model on neither list is unavailable until sync but isn't an admin restriction.
 * Use the recorded history to identify known exclusions, with the allow list winning conflicts.
 * Reports can scope exclusions to the current catalog; Auto and the pickers use saved policy
 * without fetching a snapshot or mistaking a member-filtered picker for the full catalog.
 */
export function hasActiveOrganizationModelPolicy(
  settings: OrganizationSettings | undefined,
  catalogIds?: ReadonlySet<string>
): boolean {
  if (!settings) return false;
  if (settings.provider_allow_list !== undefined) return true;
  const stored = readModelAllowList(settings);
  if (stored?.length === 0) return true;
  const history = settings.model_deny_list ?? [];
  if (!stored) return history.length > 0;
  if (history.length === 0) return false;
  const allowed = new Set(stored.map(normalizeModelId));
  return history.some(entry => {
    const id = normalizeModelId(entry);
    return !allowed.has(id) && (!catalogIds || catalogIds.has(id));
  });
}

/**
 * The normalized model ids an enterprise organization's model policy admits, or `undefined` when
 * the allow list does not apply: for any other plan, and for an enterprise organization whose list
 * is not initialized yet. That is a new enterprise organization, or one whose settings were
 * replaced wholesale, until the next provider sync cycle initializes its list. Such an
 * organization falls back to `model_deny_list` alone, which is what that initialization computes
 * the list from. The fallback is deliberate: failing closed would block every model for these
 * organizations until the next cycle, and the window is one cycle for an organization whose access
 * the sync has not had a chance to shape. For an organization with `disable_new_models`, the
 * initialization leaves out the models new to the catalog in that cycle, so only those can be
 * admitted by the fallback first and disabled by the list after.
 */
export function getEnforcedModelAllowList(
  organization: Pick<Organization, 'plan' | 'settings'>
): ReadonlySet<string> | undefined {
  if (organization.plan !== 'enterprise') return undefined;
  const modelAllowList = readModelAllowList(organization.settings ?? {});
  return modelAllowList === undefined ? undefined : new Set(modelAllowList.map(normalizeModelId));
}
