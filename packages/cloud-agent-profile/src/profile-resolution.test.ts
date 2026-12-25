import { describe, test, expect } from 'vitest';
import {
  appliesRepoBindings,
  canonicalRepoFullName,
  canApplyRepoBinding,
  isSupportedRepoBindingPlatform,
  resolveProfileLayers,
  resolveRepoBindingProfileId,
} from './profile-resolution';

// Short fake UUIDs, only identity matters in this pure-logic test.
const REPO_P = 'repo-profile';
const DEFAULT_P = 'default-profile';
const EXPLICIT_P = 'explicit-profile';

describe('resolveProfileLayers', () => {
  test('nothing picked and no fallbacks: nothing applies', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: null,
        effectiveDefaultProfileId: null,
        explicitOverrideProfileId: null,
      })
    ).toEqual({ base: null, top: null });
  });

  test('only effective default: default fills the top slot', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: null,
        effectiveDefaultProfileId: DEFAULT_P,
        explicitOverrideProfileId: null,
      })
    ).toEqual({
      base: null,
      top: { profileId: DEFAULT_P, source: 'default' },
    });
  });

  test('only repo binding: repo binding fills the base slot', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: REPO_P,
        effectiveDefaultProfileId: null,
        explicitOverrideProfileId: null,
      })
    ).toEqual({
      base: { profileId: REPO_P, source: 'repo-binding' },
      top: null,
    });
  });

  test('repo binding + effective default: both apply (default on top of repo)', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: REPO_P,
        effectiveDefaultProfileId: DEFAULT_P,
        explicitOverrideProfileId: null,
      })
    ).toEqual({
      base: { profileId: REPO_P, source: 'repo-binding' },
      top: { profileId: DEFAULT_P, source: 'default' },
    });
  });

  test('repo binding + explicit override: both apply (override on top of repo)', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: REPO_P,
        effectiveDefaultProfileId: null,
        explicitOverrideProfileId: EXPLICIT_P,
      })
    ).toEqual({
      base: { profileId: REPO_P, source: 'repo-binding' },
      top: { profileId: EXPLICIT_P, source: 'explicit' },
    });
  });

  test('repo binding + default + explicit: explicit replaces default in the top slot', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: REPO_P,
        effectiveDefaultProfileId: DEFAULT_P,
        explicitOverrideProfileId: EXPLICIT_P,
      })
    ).toEqual({
      base: { profileId: REPO_P, source: 'repo-binding' },
      top: { profileId: EXPLICIT_P, source: 'explicit' },
    });
  });

  test('explicit pick replaces the default in the top slot (no repo binding)', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: null,
        effectiveDefaultProfileId: DEFAULT_P,
        explicitOverrideProfileId: EXPLICIT_P,
      })
    ).toEqual({
      base: null,
      top: { profileId: EXPLICIT_P, source: 'explicit' },
    });
  });

  test('explicit pick equal to the repo binding is deduped to a no-op top', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: REPO_P,
        effectiveDefaultProfileId: null,
        explicitOverrideProfileId: REPO_P,
      })
    ).toEqual({
      base: { profileId: REPO_P, source: 'repo-binding' },
      top: null,
    });
  });

  test('default equal to the repo binding is deduped to a no-op top', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: REPO_P,
        effectiveDefaultProfileId: REPO_P,
        explicitOverrideProfileId: null,
      })
    ).toEqual({
      base: { profileId: REPO_P, source: 'repo-binding' },
      top: null,
    });
  });

  test('explicit pick equal to the effective default: explicit alone in top slot', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: null,
        effectiveDefaultProfileId: DEFAULT_P,
        explicitOverrideProfileId: DEFAULT_P,
      })
    ).toEqual({
      base: null,
      top: { profileId: DEFAULT_P, source: 'explicit' },
    });
  });

  test('explicit pick with no repo binding and no default: explicit alone in top slot', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: null,
        effectiveDefaultProfileId: null,
        explicitOverrideProfileId: EXPLICIT_P,
      })
    ).toEqual({
      base: null,
      top: { profileId: EXPLICIT_P, source: 'explicit' },
    });
  });
});

describe('canonicalRepoFullName', () => {
  test('trims and lowercases repository full names', () => {
    expect(canonicalRepoFullName('  Org/Repo  ')).toBe('org/repo');
    expect(canonicalRepoFullName('Org/Repo')).toBe('org/repo');
  });
});

describe('isSupportedRepoBindingPlatform', () => {
  test('accepts only GitHub and GitLab', () => {
    expect(isSupportedRepoBindingPlatform('github')).toBe(true);
    expect(isSupportedRepoBindingPlatform('gitlab')).toBe(true);
    expect(isSupportedRepoBindingPlatform('bitbucket')).toBe(false);
    expect(isSupportedRepoBindingPlatform(undefined)).toBe(false);
    expect(isSupportedRepoBindingPlatform(null)).toBe(false);
  });
});

describe('canApplyRepoBinding', () => {
  test('requires a V1 environment, non-empty repo, and supported platform', () => {
    expect(
      canApplyRepoBinding({
        environment: {},
        repoFullName: 'Org/Repo',
        platform: 'github',
      })
    ).toBe(true);
    expect(
      canApplyRepoBinding({
        repoFullName: 'Org/Repo',
        platform: 'gitlab',
      })
    ).toBe(true);
    expect(
      canApplyRepoBinding({
        environment: { repositories: [] },
        repoFullName: 'Org/Repo',
        platform: 'github',
      })
    ).toBe(false);
    expect(
      canApplyRepoBinding({
        environment: {},
        repoFullName: '   ',
        platform: 'github',
      })
    ).toBe(false);
    expect(
      canApplyRepoBinding({
        environment: {},
        repoFullName: 'Org/Repo',
        platform: undefined,
      })
    ).toBe(false);
    expect(
      canApplyRepoBinding({
        environment: {},
        repoFullName: 'Org/Repo',
        platform: 'bitbucket',
      })
    ).toBe(false);
  });
});

describe('resolveRepoBindingProfileId', () => {
  const bindings = [
    { repoFullName: 'Org/Repo', platform: 'github', profileId: 'github-profile' },
    { repoFullName: 'org/other', platform: 'gitlab', profileId: 'gitlab-profile' },
  ];

  test('matches supported platforms by exact platform and canonical repo full name', () => {
    expect(
      resolveRepoBindingProfileId({
        bindings,
        repoFullName: '  org/repo ',
        platform: 'github',
      })
    ).toBe('github-profile');
    expect(
      resolveRepoBindingProfileId({
        bindings: [{ ...bindings[1], repoFullName: '  ORG/OTHER ' }],
        repoFullName: 'org/other',
        platform: 'gitlab',
      })
    ).toBe('gitlab-profile');
  });

  test('ignores cached bindings without a supported platform', () => {
    expect(
      resolveRepoBindingProfileId({
        bindings,
        repoFullName: 'Org/Repo',
        platform: undefined,
      })
    ).toBeNull();
    expect(
      resolveRepoBindingProfileId({
        bindings,
        repoFullName: 'Org/Repo',
        platform: 'bitbucket',
      })
    ).toBeNull();
  });

  test('requires exact platform match', () => {
    expect(
      resolveRepoBindingProfileId({
        bindings,
        repoFullName: 'Org/Repo',
        platform: 'gitlab',
      })
    ).toBeNull();
  });

  test('ignores cached bindings when bindings cannot apply', () => {
    expect(
      resolveRepoBindingProfileId({
        bindings,
        environment: { repositories: [{}] },
        repoFullName: 'Org/Repo',
        platform: 'github',
      })
    ).toBeNull();
    expect(
      resolveRepoBindingProfileId({
        bindings,
        repoFullName: '   ',
        platform: 'github',
      })
    ).toBeNull();
  });
});

describe('appliesRepoBindings', () => {
  test('repository bindings apply with no environment and for a V1 environment', () => {
    expect(appliesRepoBindings(undefined)).toBe(true);
    expect(appliesRepoBindings(null)).toBe(true);
    expect(appliesRepoBindings({})).toBe(true);
  });

  test('repository bindings do not apply for a V2 environment, whatever its repository count', () => {
    expect(appliesRepoBindings({ repositories: [] })).toBe(false);
    expect(appliesRepoBindings({ repositories: [{}, {}] })).toBe(false);
  });
});
