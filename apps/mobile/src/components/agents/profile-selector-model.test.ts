import { describe, expect, it } from 'vitest';

import { buildProfileSelectorState, type ProfileSelectorProfile } from './profile-selector-model';

function profile(
  overrides: Partial<ProfileSelectorProfile> & { id: string; name: string }
): ProfileSelectorProfile {
  return {
    varCount: 0,
    commandCount: 0,
    isDefault: false,
    ownerType: 'user',
    ...overrides,
  };
}

const ORG_PROFILE = profile({
  id: 'org-1',
  name: 'Org Backend',
  ownerType: 'organization',
  varCount: 3,
  commandCount: 1,
  isDefault: true,
});
const PERSONAL_PROFILE = profile({ id: 'user-1', name: 'My Setup', isDefault: false });
const PERSONAL_DEFAULT = profile({ id: 'user-2', name: 'My Default', isDefault: true });

describe('buildProfileSelectorState', () => {
  it('resolves an organization profile in organization context', () => {
    const state = buildProfileSelectorState({
      organizationId: 'org-1',
      orgProfiles: [ORG_PROFILE],
      personalProfiles: [PERSONAL_PROFILE],
      effectiveDefaultId: 'org-1',
      selectedProfileId: 'org-1',
    });

    expect(state.selectedProfile?.name).toBe('Org Backend');
  });

  it('falls back to a personal profile in organization context', () => {
    const state = buildProfileSelectorState({
      organizationId: 'org-1',
      orgProfiles: [ORG_PROFILE],
      personalProfiles: [PERSONAL_PROFILE, PERSONAL_DEFAULT],
      effectiveDefaultId: 'org-1',
      selectedProfileId: 'user-2',
    });

    expect(state.selectedProfile?.name).toBe('My Default');
  });

  it('resolves a personal profile in personal context', () => {
    const state = buildProfileSelectorState({
      organizationId: undefined,
      orgProfiles: [ORG_PROFILE],
      personalProfiles: [PERSONAL_PROFILE, PERSONAL_DEFAULT],
      effectiveDefaultId: null,
      selectedProfileId: 'user-2',
    });

    expect(state.selectedProfile?.name).toBe('My Default');
  });

  it('ignores organization profiles in personal context', () => {
    const state = buildProfileSelectorState({
      organizationId: undefined,
      orgProfiles: [ORG_PROFILE],
      personalProfiles: [PERSONAL_PROFILE],
      effectiveDefaultId: 'org-1',
      selectedProfileId: 'org-1',
    });

    expect(state.selectedProfile).toBeNull();
  });

  it('returns no selected profile when the id is null', () => {
    const state = buildProfileSelectorState({
      organizationId: undefined,
      orgProfiles: [ORG_PROFILE],
      personalProfiles: [PERSONAL_PROFILE, PERSONAL_DEFAULT],
      effectiveDefaultId: null,
      selectedProfileId: null,
    });

    expect(state.selectedProfile).toBeNull();
  });

  it('returns no selected profile when the id names nothing in the list', () => {
    const state = buildProfileSelectorState({
      organizationId: undefined,
      orgProfiles: [],
      personalProfiles: [PERSONAL_PROFILE],
      effectiveDefaultId: null,
      selectedProfileId: 'deleted',
    });

    expect(state.selectedProfile).toBeNull();
  });
});
