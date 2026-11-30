import type { Organization } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';

/*
 * An enterprise organization's model access is enforced from `model_allow_list`: a model that
 * model policy covers is admitted at the organization level only when its normalized id is on the
 * list (and not on `model_deny_list`, which writers keep disjoint from it). The provider sync and
 * the settings router maintain the list; see `apps/web/src/lib/organizations/model-allow-list.ts`.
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
 * the list from, so the fallback admits nothing the list will not.
 */
export function getEnforcedModelAllowList(
  organization: Pick<Organization, 'plan' | 'settings'>
): ReadonlySet<string> | undefined {
  if (organization.plan !== 'enterprise') return undefined;
  const modelAllowList = readModelAllowList(organization.settings ?? {});
  return modelAllowList === undefined ? undefined : new Set(modelAllowList.map(normalizeModelId));
}
