/**
 * Pure view-model helpers for the mobile profile manager.
 *
 * No React and no React Native imports: every function here is unit-tested
 * directly in `profile-list-model.test.ts`. The screens own rendering; this
 * module owns the section ordering, the effective-default rule, and the flat
 * list items the virtualized list renders. The count summary each row shows
 * comes from `profileCountItems`, the one path every profile surface shares.
 */

import { type TFunction } from 'i18next';

import {
  formatProfileCountItems,
  type ProfileCountCounts,
  profileCountItems,
} from '@/lib/profile-count-labels';

export type ProfileSectionKey = 'organization' | 'personal';

export type ProfileDefaultSource = {
  id: string;
  isDefault: boolean;
};

export type ProfileSection<TProfile> = {
  key: ProfileSectionKey;
  /**
   * Catalog key for the section header. Absent for the single untitled
   * section a personal-context list renders; the screen renders it through
   * `t()` with the reviewed English heading as the fallback.
   */
  titleKey?: string;
  profiles: TProfile[];
};

/** Where a grouped row sits inside its card, matching `RowGroupPosition`. */
export type ProfileListRowPosition = 'only' | 'first' | 'middle' | 'last';

export type ProfileListRowSource = ProfileCountCounts & {
  id: string;
  name: string;
  isDefault: boolean;
};

export type ProfileListHeadingItem = {
  kind: 'section-heading';
  key: string;
  owner: ProfileSectionKey;
  label: string;
};

export type ProfileListProfileItem<TProfile extends ProfileListRowSource> = {
  kind: 'profile';
  key: string;
  profile: TProfile;
  subtitle: string;
  isDefault: boolean;
  accessibilityLabel: string;
  position: ProfileListRowPosition;
};

export type ProfileListRepoHeadingItem = {
  kind: 'repo-heading';
  key: string;
  label: string;
};

export type ProfileListRepoDefaultsItem = {
  kind: 'repo-defaults';
  key: string;
  title: string;
  accessibilityLabel: string;
};

export type ProfileListItem<TProfile extends ProfileListRowSource> =
  | ProfileListHeadingItem
  | ProfileListProfileItem<TProfile>
  | ProfileListRepoHeadingItem
  | ProfileListRepoDefaultsItem;

/**
 * Group profiles into the sections the list renders. A personal context is a
 * single untitled section; an organization context shows Organization then
 * Personal. Empty groups are dropped so the screen never renders a dangling
 * header, and an empty result is the screen's empty state.
 */
export function buildProfileSections<TProfile>({
  orgProfiles,
  personalProfiles,
  isOrgContext,
}: Readonly<{
  orgProfiles: readonly TProfile[];
  personalProfiles: readonly TProfile[];
  isOrgContext: boolean;
}>): ProfileSection<TProfile>[] {
  if (!isOrgContext) {
    return personalProfiles.length > 0
      ? [{ key: 'personal', profiles: [...personalProfiles] }]
      : [];
  }
  const sections: ProfileSection<TProfile>[] = [];
  if (orgProfiles.length > 0) {
    sections.push({
      key: 'organization',
      titleKey: 'profiles.list.organizationHeading',
      profiles: [...orgProfiles],
    });
  }
  if (personalProfiles.length > 0) {
    sections.push({
      key: 'personal',
      titleKey: 'profiles.list.personalHeading',
      profiles: [...personalProfiles],
    });
  }
  return sections;
}

/**
 * Whether `profile` is the profile a session would auto-load.
 *
 * `effectiveDefaultId` is already resolved by the server
 * (`agent-profiles-router.ts` `listCombined`: personal default wins over org
 * default) or by `useAgentProfileList` for a personal context. When it is null
 * no default is resolved, so fall back to the profile's own flag — the same
 * rule the web list uses for a personal context.
 */
export function isEffectiveDefault(
  profile: ProfileDefaultSource,
  effectiveDefaultId: string | null
): boolean {
  return effectiveDefaultId === null ? profile.isDefault : profile.id === effectiveDefaultId;
}

function rowPosition(index: number, count: number): ProfileListRowPosition {
  if (count === 1) {
    return 'only';
  }
  if (index === 0) {
    return 'first';
  }
  return index === count - 1 ? 'last' : 'middle';
}

function profileAccessibilityLabel({
  profile,
  subtitle,
  isDefault,
  t,
}: Readonly<{
  profile: ProfileListRowSource;
  subtitle: string;
  isDefault: boolean;
  t: TFunction;
}>): string {
  // The star is a visual mark inside the pressable row, so the row's own name
  // has to carry the state it announces. TalkBack never reads
  // `accessibilityHint` (React Native maps it to the node's tooltip), so the
  // action belongs in the name as well.
  return [
    profile.name,
    subtitle,
    isDefault ? t('profiles.defaultSectionTitle') : '',
    t('profiles.openHint'),
  ]
    .filter(part => part.length > 0)
    .join(', ');
}

/**
 * Flatten the owner sections into the items one virtualized list renders:
 * section headings, profile rows with their memoizable view data and group
 * position, then the trailing Repositories heading and repo-defaults entry
 * whenever at least one profile exists.
 */
export function buildProfileListItems<TProfile extends ProfileListRowSource>({
  sections,
  effectiveDefaultId,
  t,
  ownerLabel,
}: Readonly<{
  sections: readonly ProfileSection<TProfile>[];
  effectiveDefaultId: string | null;
  t: TFunction;
  ownerLabel: (owner: ProfileSectionKey) => string;
}>): ProfileListItem<TProfile>[] {
  const items: ProfileListItem<TProfile>[] = [];
  for (const section of sections) {
    const count = section.profiles.length;
    if (count > 0) {
      if (section.titleKey) {
        items.push({
          kind: 'section-heading',
          key: `section:${section.key}`,
          owner: section.key,
          label: ownerLabel(section.key),
        });
      }
      for (const [index, profile] of section.profiles.entries()) {
        const subtitle = formatProfileCountItems(t, profileCountItems(profile)).join(' · ');
        const isDefault = isEffectiveDefault(profile, effectiveDefaultId);
        items.push({
          kind: 'profile',
          key: `profile:${profile.id}`,
          profile,
          subtitle,
          isDefault,
          accessibilityLabel: profileAccessibilityLabel({ profile, subtitle, isDefault, t }),
          position: rowPosition(index, count),
        });
      }
    }
  }
  if (items.length > 0) {
    items.push({
      kind: 'repo-heading',
      key: 'repo-heading',
      label: t('common.repositories'),
    });
    items.push({
      kind: 'repo-defaults',
      key: 'repo-defaults',
      title: t('profiles.repoBindings.entryLabel'),
      accessibilityLabel: t('profiles.repoBindings.title'),
    });
  }
  return items;
}
