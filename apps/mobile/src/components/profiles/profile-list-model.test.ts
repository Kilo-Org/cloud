import { type TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import {
  buildProfileListItems,
  buildProfileSections,
} from '@/components/profiles/profile-list-model';

type TestProfile = {
  id: string;
  name: string;
  isDefault: boolean;
  varCount: number;
  mcpServerCount: number;
  skillCount: number;
  kiloCommandCount: number;
  commandCount: number;
  agentCount: number;
};

function profile(overrides: Partial<TestProfile> & { id: string }): TestProfile {
  return {
    name: 'Backend debugging',
    isDefault: false,
    varCount: 0,
    mcpServerCount: 0,
    skillCount: 0,
    kiloCommandCount: 0,
    commandCount: 0,
    agentCount: 0,
    ...overrides,
  };
}

const COPY: Record<string, string> = {
  'common.repositories': 'Repositories',
  'common.organization': 'Organization',
  'common.personal': 'Personal',
  'profiles.list.organizationHeading': 'Organization',
  'profiles.list.personalHeading': 'Personal',
  'profiles.defaultSectionTitle': 'Default profile',
  'profiles.openHint': 'Opens the profile',
  'profiles.repoBindings.entryLabel': 'Default profiles',
  'profiles.repoBindings.title': 'Default profiles for repos',
  'profiles.counts.vars': '{{count}} vars',
  'profiles.counts.mcp': '{{count}} MCP',
  'profiles.counts.skills': '{{count}} skills',
  'profiles.counts.commands': '{{count}} cmds',
  'profiles.counts.setupCommands': '{{count}} setup cmds',
  'profiles.counts.agents': '{{count}} agents',
};

function translate(key: string, options?: { count?: number }): string {
  return (COPY[key] ?? key).replace('{{count}}', String(options?.count ?? ''));
}

const t = translate as unknown as TFunction;
const ownerLabel = (owner: 'organization' | 'personal') =>
  owner === 'organization' ? 'Organization' : 'Personal';

const orgProfile = profile({ id: 'org-profile' });
const personalProfile = profile({ id: 'personal-profile' });

describe('buildProfileSections', () => {
  it('renders a personal context as one untitled section', () => {
    const sections = buildProfileSections({
      orgProfiles: [],
      personalProfiles: [personalProfile],
      isOrgContext: false,
    });

    expect(sections).toEqual([{ key: 'personal', profiles: [personalProfile] }]);
    expect(sections[0]?.titleKey).toBeUndefined();
  });

  it('orders an organization context Organization then Personal', () => {
    const sections = buildProfileSections({
      orgProfiles: [orgProfile],
      personalProfiles: [personalProfile],
      isOrgContext: true,
    });

    expect(sections.map(section => section.key)).toEqual(['organization', 'personal']);
    expect(sections.map(section => section.titleKey)).toEqual([
      'profiles.list.organizationHeading',
      'profiles.list.personalHeading',
    ]);
    expect(sections[0]?.profiles).toEqual([orgProfile]);
    expect(sections[1]?.profiles).toEqual([personalProfile]);
  });

  it('drops an empty group so no section header dangles', () => {
    const sections = buildProfileSections({
      orgProfiles: [],
      personalProfiles: [personalProfile],
      isOrgContext: true,
    });

    expect(sections).toEqual([
      { key: 'personal', titleKey: 'profiles.list.personalHeading', profiles: [personalProfile] },
    ]);
  });

  it('returns no sections when the context has no profiles', () => {
    expect(
      buildProfileSections({ orgProfiles: [], personalProfiles: [], isOrgContext: false })
    ).toEqual([]);
    expect(
      buildProfileSections({ orgProfiles: [], personalProfiles: [], isOrgContext: true })
    ).toEqual([]);
  });
});

describe('effective-default marking', () => {
  it('does not mark an organization profile flagged isDefault when no effective default is resolved', () => {
    const orgDefault = profile({ id: 'org-default', name: 'Org default', isDefault: true });
    const sections = buildProfileSections({
      orgProfiles: [orgDefault],
      personalProfiles: [],
      isOrgContext: true,
    });

    const items = buildProfileListItems({
      sections,
      organizationId: 'org-1',
      effectiveDefaultId: null,
      t,
      ownerLabel,
    });

    const row = items.find(item => item.kind === 'profile');
    expect(row).toMatchObject({
      isDefault: false,
      accessibilityLabel: 'Org default, Opens the profile',
    });
  });

  it('marks the organization profile matching the resolved effective default', () => {
    const orgDefault = profile({ id: 'org-default', name: 'Org default', isDefault: true });
    const personalDefault = profile({
      id: 'personal-default',
      name: 'Personal default',
      isDefault: true,
    });
    const sections = buildProfileSections({
      orgProfiles: [orgDefault],
      personalProfiles: [personalDefault],
      isOrgContext: true,
    });

    const items = buildProfileListItems({
      sections,
      organizationId: 'org-1',
      effectiveDefaultId: personalDefault.id,
      t,
      ownerLabel,
    });

    const rows = items.filter(item => item.kind === 'profile');
    expect(rows.map(row => [row.profile.id, row.isDefault])).toEqual([
      ['org-default', false],
      ['personal-default', true],
    ]);
  });

  it('resolves personal-context defaults from the profile flag', () => {
    const sections = buildProfileSections({
      orgProfiles: [],
      personalProfiles: [
        profile({ id: 'a', name: 'A', isDefault: true }),
        profile({ id: 'b', name: 'B' }),
      ],
      isOrgContext: false,
    });

    const items = buildProfileListItems({
      sections,
      organizationId: undefined,
      effectiveDefaultId: null,
      t,
      ownerLabel,
    });

    const rows = items.filter(item => item.kind === 'profile');
    expect(rows.map(row => [row.profile.id, row.isDefault])).toEqual([
      ['a', true],
      ['b', false],
    ]);
  });
});

describe('buildProfileListItems', () => {
  it('flattens owner sections, row-group positions, row view models, and the trailing repo entry', () => {
    const sectionOrgProfile = profile({
      id: 'org-1',
      name: 'Org profile',
      varCount: 1,
    });
    const personalFirst = profile({
      id: 'personal-1',
      name: 'Personal first',
      mcpServerCount: 2,
      commandCount: 9,
    });
    const personalDefault = profile({
      id: 'personal-2',
      name: 'Personal default',
      isDefault: true,
    });
    const sections = buildProfileSections({
      orgProfiles: [sectionOrgProfile],
      personalProfiles: [personalFirst, personalDefault],
      isOrgContext: true,
    });

    const items = buildProfileListItems({
      sections,
      organizationId: 'org-1',
      effectiveDefaultId: personalFirst.id,
      t,
      ownerLabel,
    });

    expect(
      items.map(item =>
        item.kind === 'profile'
          ? { kind: item.kind, id: item.profile.id, position: item.position }
          : item.kind
      )
    ).toEqual([
      'section-heading',
      { kind: 'profile', id: 'org-1', position: 'only' },
      'section-heading',
      { kind: 'profile', id: 'personal-1', position: 'first' },
      { kind: 'profile', id: 'personal-2', position: 'last' },
      'repo-heading',
      'repo-defaults',
    ]);
    const headingLabels: string[] = [];
    for (const item of items) {
      if (item.kind === 'section-heading') {
        headingLabels.push(item.label);
      }
    }
    expect(headingLabels).toEqual(['Organization', 'Personal']);

    const firstPersonal = items.find(
      item => item.kind === 'profile' && item.profile.id === 'personal-1'
    );
    expect(firstPersonal).toMatchObject({
      subtitle: '2 MCP · 9 setup cmds',
      isDefault: true,
      accessibilityLabel:
        'Personal first, 2 MCP · 9 setup cmds, Default profile, Opens the profile',
    });
    const secondPersonal = items.find(
      item => item.kind === 'profile' && item.profile.id === 'personal-2'
    );
    expect(secondPersonal).toMatchObject({
      subtitle: '',
      isDefault: false,
      accessibilityLabel: 'Personal default, Opens the profile',
    });
    expect(items.at(-2)).toEqual({
      kind: 'repo-heading',
      key: 'repo-heading',
      label: 'Repositories',
    });
    expect(items.at(-1)).toEqual({
      kind: 'repo-defaults',
      key: 'repo-defaults',
      title: 'Default profiles',
      accessibilityLabel: 'Default profiles for repos',
    });
  });

  it('keeps a personal context as untitled rows and marks middle positions', () => {
    const sections = buildProfileSections({
      orgProfiles: [],
      personalProfiles: [
        profile({ id: 'a', name: 'A' }),
        profile({ id: 'b', name: 'B' }),
        profile({ id: 'c', name: 'C' }),
      ],
      isOrgContext: false,
    });

    const items = buildProfileListItems({
      sections,
      organizationId: undefined,
      effectiveDefaultId: null,
      t,
      ownerLabel,
    });

    expect(items.some(item => item.kind === 'section-heading')).toBe(false);
    const positions: string[] = [];
    for (const item of items) {
      if (item.kind === 'profile') {
        positions.push(item.position);
      }
    }
    expect(positions).toEqual(['first', 'middle', 'last']);
    expect(items.at(-2)?.kind).toBe('repo-heading');
    expect(items.at(-1)?.kind).toBe('repo-defaults');
  });

  it('returns no items and computes no copy when there are no profiles', () => {
    let calls = 0;
    const countingTranslate = ((key: string, options?: { count?: number }) => {
      calls += 1;
      return translate(key, options);
    }) as unknown as TFunction;

    const items = buildProfileListItems({
      sections: [],
      organizationId: undefined,
      effectiveDefaultId: null,
      t: countingTranslate,
      ownerLabel: () => {
        calls += 1;
        return 'Owner';
      },
    });

    expect(items).toEqual([]);
    expect(calls).toBe(0);
  });

  it('computes each profile row model once per flat build', () => {
    const profiles = Array.from({ length: 25 }, (_, index) =>
      profile({ id: `p-${index}`, name: `Profile ${index}`, varCount: index + 1 })
    );
    const sections = buildProfileSections({
      orgProfiles: [],
      personalProfiles: profiles,
      isOrgContext: false,
    });
    let countLookups = 0;
    const countingTranslate = ((key: string, options?: { count?: number }) => {
      if (key.startsWith('profiles.counts.')) {
        countLookups += 1;
      }
      return translate(key, options);
    }) as unknown as TFunction;

    const items = buildProfileListItems({
      sections,
      organizationId: undefined,
      effectiveDefaultId: null,
      t: countingTranslate,
      ownerLabel,
    });

    // One formatted count per profile, plus the two trailing repo-entry rows.
    expect(items.filter(item => item.kind === 'profile')).toHaveLength(25);
    expect(countLookups).toBe(25);
  });
});
