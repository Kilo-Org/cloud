/**
 * Pure option model for the advanced-config profile selector.
 *
 * Shared grouping, effective-default resolution, and selected-profile
 * resolution live in `@kilocode/app-shared/agent-profile`; this module maps
 * them to the mobile selector's translated rows: the no-override row, an
 * Organization Profiles group and a Personal Profiles group (owner icons,
 * effective-default star), then the `Manage profiles...` and
 * `Default profiles for repos` entries. The no-override row drops the override
 * and the effective default still applies, so it is labeled `Default profile`
 * whenever the context has one and only says `No profile` when nothing applies
 * at all.
 *
 * No React and no React Native imports: every function here is unit-tested
 * directly in `profile-selector-model.test.ts`. The row owns rendering; this
 * module owns the row list and the selected-row resolution.
 */

import {
  buildProfileSelectorModel,
  type ProfileSelectorOwnerType,
  type ProfileSelectorProfile,
} from '@kilocode/app-shared/agent-profile';

export type { ProfileSelectorOwnerType, ProfileSelectorProfile };

export const PROFILE_SELECTOR_KEYS = {
  /**
   * The no-override row when an effective default applies: the row clears the
   * pick and that default is what the session then runs on.
   */
  noOverrideWithDefault: 'profiles.defaultSectionTitle',
  /** The no-override row when no profile would apply: nothing is selected. */
  noProfile: 'agentChat.newSession.noProfile',
  manageProfiles: 'agentChat.newSession.manageProfiles',
  repoDefaults: 'profiles.repoBindings.title',
  organizationProfiles: 'agentChat.newSession.organizationProfiles',
  personalProfiles: 'agentChat.newSession.personalProfiles',
  yourProfiles: 'agentChat.newSession.yourProfiles',
} as const;

/**
 * One row of the selector sheet, in render order. A `header` row opens a
 * group; `profile` rows are the choices; `none`, `manage` and `repo-defaults`
 * are the fixed entries. The `none` row is the no-override choice: it clears
 * the pick, so it names the effective default when the context has one.
 */
type ProfileSelectorRow =
  | Readonly<{ kind: 'none'; key: 'none'; labelKey: string }>
  | Readonly<{ kind: 'header'; key: 'organization' | 'personal'; labelKey: string }>
  | Readonly<{
      kind: 'profile';
      key: string;
      profile: ProfileSelectorProfile;
      isEffectiveDefault: boolean;
    }>
  | Readonly<{ kind: 'manage'; key: 'manage'; labelKey: string }>
  | Readonly<{ kind: 'repo-defaults'; key: 'repo-defaults'; labelKey: string }>;

export type ProfileSelectorState = Readonly<{
  rows: ProfileSelectorRow[];
  /** The selected profile, or null when the id names nothing in the list. */
  selectedProfile: ProfileSelectorProfile | null;
  /** True when the selected profile is the effective default for the context. */
  selectedIsEffectiveDefault: boolean;
  /**
   * The label for the `none` row and for the closed selector row while no
   * override is picked: `Default profile` when an effective default applies,
   * `No profile` when nothing does.
   */
  noOverrideLabelKey: string;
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
  /**
   * Whether to offer the `Default profiles...` entry. The caller
   * omits it until the repo-bindings surface exists, so no dead entry shows.
   */
  includeRepoDefaults?: boolean;
}>;

/**
 * Build the selector's row list and selected row. In org context the effective
 * default is `effectiveDefaultId` for both groups; in personal context it is
 * the profile's own `isDefault` flag (matching the web selector).
 */
export function buildProfileSelectorState({
  organizationId,
  orgProfiles,
  personalProfiles,
  effectiveDefaultId,
  selectedProfileId,
  includeRepoDefaults = true,
}: BuildProfileSelectorStateInput): ProfileSelectorState {
  const isOrganization = organizationId !== undefined;
  const model = buildProfileSelectorModel({
    organizationId,
    orgProfiles,
    personalProfiles,
    effectiveDefaultId,
    selectedProfileId,
  });
  // The no-override row hands the session to the effective default, so it only
  // claims `No profile` when the context resolves none.
  const noOverrideLabelKey =
    model.effectiveDefaultProfile !== null
      ? PROFILE_SELECTOR_KEYS.noOverrideWithDefault
      : PROFILE_SELECTOR_KEYS.noProfile;

  const rows: ProfileSelectorRow[] = [{ kind: 'none', key: 'none', labelKey: noOverrideLabelKey }];

  for (const group of model.groups) {
    if (group.key === 'organization') {
      rows.push({
        kind: 'header',
        key: 'organization',
        labelKey: PROFILE_SELECTOR_KEYS.organizationProfiles,
      });
    } else {
      rows.push({
        kind: 'header',
        key: 'personal',
        labelKey: isOrganization
          ? PROFILE_SELECTOR_KEYS.personalProfiles
          : PROFILE_SELECTOR_KEYS.yourProfiles,
      });
    }
    for (const item of group.items) {
      rows.push({
        kind: 'profile',
        key: item.profile.id,
        profile: item.profile,
        isEffectiveDefault: item.isEffectiveDefault,
      });
    }
  }

  rows.push({ kind: 'manage', key: 'manage', labelKey: PROFILE_SELECTOR_KEYS.manageProfiles });
  if (includeRepoDefaults) {
    rows.push({
      kind: 'repo-defaults',
      key: 'repo-defaults',
      labelKey: PROFILE_SELECTOR_KEYS.repoDefaults,
    });
  }

  return {
    rows,
    selectedProfile: model.selectedProfile,
    selectedIsEffectiveDefault: model.selectedIsEffectiveDefault,
    noOverrideLabelKey,
  };
}
