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

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useCombinedProfiles: () => mockCombined,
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
    mockRegular = {
      data: [PERSONAL_PROFILE, PERSONAL_DEFAULT],
      isLoading: false,
      error: undefined,
      refetch: jest.fn(),
    };
    mockCombined = { data: undefined, isLoading: false, error: undefined, refetch: jest.fn() };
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
});
