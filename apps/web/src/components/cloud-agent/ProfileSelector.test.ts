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
let mockSelectorSummaries: unknown;
const combinedEnabledCalls: boolean[] = [];
const selectorSummariesEnabledCalls: boolean[] = [];

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useCombinedProfiles: (options: { enabled?: boolean }) => {
    combinedEnabledCalls.push(options.enabled ?? true);
    return mockCombined;
  },
  useProfileSelectorSummaries: (options: { enabled?: boolean }) => {
    selectorSummariesEnabledCalls.push(options.enabled ?? true);
    return mockSelectorSummaries;
  },
  useProfiles: () => mockRegular,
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
const ORG_PROFILE = {
  id: 'org-1',
  name: 'Org Setup',
  description: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ownerType: 'organization',
  varCount: 2,
  commandCount: 1,
  mcpServerCount: 0,
  skillCount: 0,
  agentCount: 0,
  kiloCommandCount: 0,
  instructionCount: 0,
  isDefault: true,
};
const ORG_SELECTOR_SUMMARY = {
  id: ORG_PROFILE.id,
  name: ORG_PROFILE.name,
  description: ORG_PROFILE.description,
  createdAt: ORG_PROFILE.createdAt,
  updatedAt: ORG_PROFILE.updatedAt,
  varCount: ORG_PROFILE.varCount,
  commandCount: ORG_PROFILE.commandCount,
  isDefault: ORG_PROFILE.isDefault,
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
    combinedEnabledCalls.length = 0;
    selectorSummariesEnabledCalls.length = 0;
    mockRegular = {
      data: [PERSONAL_PROFILE, PERSONAL_DEFAULT],
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };
    mockCombined = { data: undefined, isLoading: false, error: undefined, refetch: jest.fn() };
    mockSelectorSummaries = {
      data: [ORG_SELECTOR_SUMMARY],
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };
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

  it('uses selector summaries instead of combined profiles for org-only selection', () => {
    mockCombined = {
      data: undefined,
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };

    const markup = renderToStaticMarkup(
      createElement(ProfileSelector, {
        organizationId: '00000000-0000-4000-8000-000000000001',
        selectedProfileId: ORG_PROFILE.id,
        orgProfilesOnly: true,
        onProfileSelect: jest.fn(),
      })
    );

    expect(selectorSummariesEnabledCalls).toEqual([true]);
    expect(combinedEnabledCalls).toEqual([false]);
    expect(triggerMarkup(markup)).toContain('Org Setup');
    expect(triggerMarkup(markup)).toContain('lucide-star');
    expect(markup).toContain('(2 vars, 1 cmds)');
    expect(markup).not.toContain('My Setup');
  });

  it('shows the selector-summaries loading state for org-only selection', () => {
    mockSelectorSummaries = {
      data: undefined,
      isLoading: true,
      error: undefined,
      refetch: jest.fn(),
    };

    const markup = renderToStaticMarkup(
      createElement(ProfileSelector, {
        organizationId: '00000000-0000-4000-8000-000000000001',
        selectedProfileId: ORG_PROFILE.id,
        orgProfilesOnly: true,
        onProfileSelect: jest.fn(),
      })
    );

    expect(selectorSummariesEnabledCalls).toEqual([true]);
    expect(markup).toContain('Loading...');
  });

  it('shows the selector-summaries error state for org-only selection', () => {
    mockSelectorSummaries = {
      data: undefined,
      isLoading: false,
      error: new Error('Failed to load selector summaries'),
      refetch: jest.fn(),
    };

    const markup = renderToStaticMarkup(
      createElement(ProfileSelector, {
        organizationId: '00000000-0000-4000-8000-000000000001',
        selectedProfileId: ORG_PROFILE.id,
        orgProfilesOnly: true,
        onProfileSelect: jest.fn(),
      })
    );

    expect(selectorSummariesEnabledCalls).toEqual([true]);
    expect(markup).toContain('Failed to load profiles');
  });

  it('omits personal profiles when orgProfilesOnly is set with an onProfileApplied handler', () => {
    mockCombined = {
      data: {
        orgProfiles: [ORG_PROFILE],
        personalProfiles: [PERSONAL_PROFILE],
        effectiveDefaultId: ORG_PROFILE.id,
      },
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };

    const markup = renderToStaticMarkup(
      createElement(ProfileSelector, {
        organizationId: '00000000-0000-4000-8000-000000000001',
        selectedProfileId: ORG_PROFILE.id,
        orgProfilesOnly: true,
        onProfileSelect: jest.fn(),
        onProfileApplied: jest.fn(),
      })
    );

    expect(triggerMarkup(markup)).toContain('Org Setup');
    expect(markup).not.toContain('My Setup');
  });

  it('stars the org default for org-only selection with onProfileApplied even when a personal default wins', () => {
    mockCombined = {
      data: {
        orgProfiles: [ORG_PROFILE],
        personalProfiles: [PERSONAL_DEFAULT],
        effectiveDefaultId: PERSONAL_DEFAULT.id,
      },
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };

    const markup = renderToStaticMarkup(
      createElement(ProfileSelector, {
        organizationId: '00000000-0000-4000-8000-000000000001',
        selectedProfileId: ORG_PROFILE.id,
        orgProfilesOnly: true,
        onProfileSelect: jest.fn(),
        onProfileApplied: jest.fn(),
      })
    );

    expect(triggerMarkup(markup)).toContain('lucide-star');
    expect(markup.match(/lucide-star/g)).toHaveLength(2);
  });
});
