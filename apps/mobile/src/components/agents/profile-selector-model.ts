/**
 * Selected-profile resolution for the mobile advanced-config panel.
 *
 * Shared grouping, effective-default resolution, and selected-profile
 * resolution live in `@kilocode/app-shared/agent-profile`; this module exposes
 * the resolved selected profile to the panel's var/command summary.
 *
 * No React and no React Native imports: this is unit-tested directly in
 * `profile-selector-model.test.ts`.
 */

import {
  buildProfileSelectorModel,
  type ProfileSelectorOwnerType,
  type ProfileSelectorProfile,
} from '@kilocode/app-shared/agent-profile';

export type { ProfileSelectorOwnerType, ProfileSelectorProfile };

export type ProfileSelectorState = Readonly<{
  /** The selected profile, or null when the id names nothing in the list. */
  selectedProfile: ProfileSelectorProfile | null;
}>;

export type BuildProfileSelectorStateInput = Readonly<{
  /** The route's organization scope; `undefined` is a personal context. */
  organizationId?: string;
  /** Organization profiles; ignored in personal context. */
  orgProfiles: readonly ProfileSelectorProfile[];
  /** Personal profiles (the `list` result in personal context). */
  personalProfiles: readonly ProfileSelectorProfile[];
  /** `listCombined.effectiveDefaultId`, or the personal default's id. */
  effectiveDefaultId: string | null;
  /** The profile the form currently holds as an override, or null for none. */
  selectedProfileId: string | null;
}>;

/**
 * Resolve the selected profile from the given profile lists. In org context it
 * searches organization then personal profiles; in personal context it searches
 * personal profiles only.
 */
export function buildProfileSelectorState({
  organizationId,
  orgProfiles,
  personalProfiles,
  effectiveDefaultId,
  selectedProfileId,
}: BuildProfileSelectorStateInput): ProfileSelectorState {
  const model = buildProfileSelectorModel({
    organizationId,
    orgProfiles,
    personalProfiles,
    effectiveDefaultId,
    selectedProfileId,
  });

  return {
    selectedProfile: model.selectedProfile,
  };
}
