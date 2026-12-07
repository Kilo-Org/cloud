import type { Organization } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';

/*
 * An enterprise organization's model access is enforced from `model_allow_list`: a model that
 * model policy covers is admitted at the organization level only when its normalized id is on the
 * list. The list is authoritative whatever `disable_new_models` says; `model_deny_list` is derived
 * from it for display, older clients and writers, which read it to tell disabled models from ones
 * the organization has not seen yet, and is not consulted for access while the list applies. The provider
 * sync and the settings router maintain the list; see
 * `apps/web/src/lib/organizations/model-allow-list.ts`.
 * Public custom LLMs are covered like any other catalog model, so one is admitted only once the
 * snapshot lists it and the sync has added it, even though it pins its own providers.
 *
 * The `model_allow_list` key was used before, with different semantics, by a feature removed in
 * April 2026, so the list is trusted only when `model_allow_list_version` is
 * `MODEL_ALLOW_LIST_VERSION`.
 */

export const MODEL_ALLOW_LIST_VERSION = 1;

/** The organization's `model_allow_list`, or `undefined` when it is absent or unmarked. */
export function readModelAllowList(settings: OrganizationSettings): readonly string[] | undefined {
  return settings.model_allow_list_version === MODEL_ALLOW_LIST_VERSION &&
    Array.isArray(settings.model_allow_list)
    ? settings.model_allow_list
    : undefined;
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
