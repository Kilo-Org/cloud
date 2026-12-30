/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest node-environment mocks must be registered before loading the component. */
// A selected personal default is starred in the dropdown; the closed trigger
// must use the same shared effective-default resolution instead of comparing
// against the organization-only effectiveDefaultId.
import { jest } from '@jest/globals';
import React, { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as ProfileSelectorModule from './ProfileSelector';

let mockRegular: unknown;
let mockCombined: unknown;
let mockSelector: unknown;
let mockRegularOptions: { organizationId?: string; enabled?: boolean } | undefined;
let mockCombinedOptions: { organizationId: string; enabled?: boolean } | undefined;
let mockSelectorOptions: { organizationId: string; enabled?: boolean } | undefined;

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useCombinedProfiles: (options: { organizationId: string; enabled?: boolean }) => {
    mockCombinedOptions = options;
    return mockCombined;
  },
  useProfiles: (options: { organizationId?: string; enabled?: boolean }) => {
    mockRegularOptions = options;
    return mockRegular;
  },
  useProfileSelectorSummaries: (options: { organizationId: string; enabled?: boolean }) => {
    mockSelectorOptions = options;
    return mockSelector;
  },
}));

jest.mock('@/components/cloud-agent/ProfilesListDialog', () => ({
  ProfilesListDialog: () => null,
}));

jest.mock('@/components/ui/button', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Button: ({ children }: { children?: ReactNode }) =>
      react.createElement('button', null, children),
  };
});

jest.mock('@/components/ui/select', () => {
  const react = jest.requireActual<typeof React>('react');
  const block = (tag: string) => {
    const Block = ({ children }: { children?: ReactNode }) =>
      react.createElement(tag, null, children);
    Block.displayName = `Mock${tag}`;
    return Block;
  };
  return {
    Select: block('div'),
    SelectTrigger: block('button'),
    SelectContent: block('div'),
    SelectGroup: block('div'),
    SelectItem: block('div'),
    SelectLabel: block('span'),
    SelectSeparator: block('hr'),
    SelectValue: ({ children }: { children?: ReactNode }) =>
      react.createElement('span', null, children),
  };
});

const { ProfileSelector } = require('./ProfileSelector') as typeof ProfileSelectorModule;

Object.assign(globalThis, { React });

const PERSONAL_PROFILE = {
  id: 'user-1',
  name: 'My Setup',
  ownerType: 'user',
  varCount: 0,
  commandCount: 0,
  isDefault: false,
};
const PERSONAL_DEFAULT = {
  ...PERSONAL_PROFILE,
  id: 'user-2',
  name: 'My Default',
  isDefault: true,
};
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const ORG_PROFILE = {
  id: 'org-1',
  name: 'Org Setup',
  description: null,
  isDefault: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  varCount: 2,
  commandCount: 1,
};
const ORG_SECONDARY = {
  ...ORG_PROFILE,
  id: 'org-2',
  name: 'Org Secondary',
  isDefault: false,
  varCount: 0,
  commandCount: 0,
};

function renderSelector(selectedProfileId: string | null): string {
  return renderToStaticMarkup(
    createElement(ProfileSelector, {
      selectedProfileId,
      onProfileSelect: jest.fn(),
    })
  );
}

function triggerMarkup(markup: string): string {
  return markup.slice(0, markup.indexOf('</button>') + '</button>'.length);
}

describe('ProfileSelector trigger default indicator', () => {
  beforeEach(() => {
    mockRegularOptions = undefined;
    mockCombinedOptions = undefined;
    mockSelectorOptions = undefined;
    mockRegular = {
      data: [PERSONAL_PROFILE, PERSONAL_DEFAULT],
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };
    mockCombined = { data: undefined, isLoading: false, error: undefined, refetch: jest.fn() };
    mockSelector = { data: undefined, isLoading: false, error: undefined, refetch: jest.fn() };
  });

  it('stars a selected personal default in the closed trigger and dropdown', () => {
    const markup = renderSelector(PERSONAL_DEFAULT.id);

    expect(triggerMarkup(markup)).toContain('lucide-star');
    expect(markup.match(/lucide-star/g)).toHaveLength(2);
  });

  it('does not star a selected non-default personal profile', () => {
    const markup = renderSelector(PERSONAL_PROFILE.id);

    expect(triggerMarkup(markup)).not.toContain('lucide-star');
    expect(markup.match(/lucide-star/g)).toHaveLength(1);
  });

  it('uses listSelector only for org-only selectors without an apply callback', () => {
    mockSelector = {
      data: [ORG_PROFILE, ORG_SECONDARY],
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };
    mockCombined = {
      data: {
        orgProfiles: [{ ...ORG_PROFILE, ownerType: 'organization' }],
        personalProfiles: [{ ...PERSONAL_PROFILE, ownerType: 'user' }],
        effectiveDefaultId: ORG_PROFILE.id,
      },
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };

    const markup = renderToStaticMarkup(
      createElement(ProfileSelector, {
        organizationId: ORG_ID,
        orgProfilesOnly: true,
        selectedProfileId: ORG_PROFILE.id,
        onProfileSelect: jest.fn(),
      })
    );

    expect(mockSelectorOptions).toEqual({ organizationId: ORG_ID, enabled: true });
    expect(mockCombinedOptions?.enabled).toBe(false);
    expect(mockRegularOptions?.enabled).toBe(false);
    expect(markup).toContain('2 vars, 1 cmds');
    expect(markup).toContain('Org Setup');
    expect(markup).not.toContain('My Setup');
    expect(markup.match(/lucide-star/g)).toHaveLength(2);
  });

  it('stars the org default from the selector rows in org-only mode', () => {
    mockSelector = {
      data: [ORG_PROFILE, ORG_SECONDARY],
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };
    mockCombined = { data: undefined, isLoading: false, error: undefined, refetch: jest.fn() };

    const markup = renderToStaticMarkup(
      createElement(ProfileSelector, {
        organizationId: ORG_ID,
        orgProfilesOnly: true,
        selectedProfileId: ORG_SECONDARY.id,
        onProfileSelect: jest.fn(),
      })
    );

    expect(triggerMarkup(markup)).not.toContain('lucide-star');
    expect(markup.match(/lucide-star/g)).toHaveLength(1);
  });

  it('keeps listCombined when an apply callback needs full profiles', () => {
    mockCombined = {
      data: {
        orgProfiles: [{ ...ORG_PROFILE, ownerType: 'organization' }],
        personalProfiles: [],
        effectiveDefaultId: ORG_PROFILE.id,
      },
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };

    const markup = renderToStaticMarkup(
      createElement(ProfileSelector, {
        organizationId: ORG_ID,
        orgProfilesOnly: true,
        selectedProfileId: ORG_PROFILE.id,
        onProfileSelect: jest.fn(),
        onProfileApplied: jest.fn(),
      })
    );

    expect(mockSelectorOptions?.enabled).toBe(false);
    expect(mockCombinedOptions?.enabled).toBe(true);
    expect(markup).toContain('2 vars, 1 cmds');
  });
});
