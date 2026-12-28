/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked modules and the component are required after the mocks register. */
import { describe, expect, it, jest } from '@jest/globals';
import {
  CODE_REVIEW_PLATFORMS,
  CODE_REVIEW_PLATFORM_CAPABILITIES,
} from '@kilocode/app-shared/code-review';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as RepositoryComboboxModule from './RepositoryCombobox';
import type { RepositoryOption } from './RepositoryCombobox';

Object.assign(globalThis, { React });

type MockProps = { children?: React.ReactNode; heading?: string };

jest.mock('@/components/ui/popover', () => ({
  Popover: ({ children }: MockProps) => createElement(React.Fragment, null, children),
  PopoverTrigger: ({ children }: MockProps) => createElement(React.Fragment, null, children),
  PopoverContent: ({ children }: MockProps) => createElement('div', null, children),
}));

jest.mock('@/components/ui/command', () => ({
  Command: ({ children }: MockProps) => createElement('div', null, children),
  CommandEmpty: ({ children }: MockProps) => createElement('div', null, children),
  CommandGroup: ({ children, heading }: MockProps) =>
    createElement('div', null, heading ? createElement('h3', null, heading) : null, children),
  CommandInput: () => null,
  CommandItem: ({ children }: MockProps) => createElement('div', null, children),
  CommandList: ({ children }: MockProps) => createElement('div', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: MockProps) => createElement('button', null, children),
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: MockProps) => createElement('span', null, children),
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => null,
}));

jest.mock('@/components/auth/GitLabLogo', () => ({
  GitLabLogo: () => null,
}));

jest.mock('@/components/auth/BitbucketLogo', () => ({
  BitbucketLogo: () => null,
}));

jest.mock('@/lib/utils', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
}));

const { RepositoryCombobox, groupRepositoriesByPlatform } =
  require('./RepositoryCombobox') as typeof RepositoryComboboxModule;

describe('RepositoryCombobox platform grouping', () => {
  const repositories: RepositoryOption[] = [
    ...CODE_REVIEW_PLATFORMS.map((platform, index) => ({
      id: `${platform}-${index}`,
      fullName: `org/${platform}-repo`,
      platform,
    })),
    { id: 'other', fullName: 'org/other-repo' },
  ];

  it('derives groups from every canonical platform capabilities label in canonical order', () => {
    const groups = groupRepositoriesByPlatform(repositories);

    expect(groups).toEqual([
      ...CODE_REVIEW_PLATFORMS.map(platform => ({
        platform,
        heading: CODE_REVIEW_PLATFORM_CAPABILITIES[platform].label,
        repositories: expect.arrayContaining([
          expect.objectContaining({ platform, fullName: expect.stringContaining(platform) }),
        ]),
      })),
      {
        heading: 'Other',
        repositories: [expect.objectContaining({ id: 'other', fullName: 'org/other-repo' })],
      },
    ]);
  });

  it('omits platforms with no repositories and keeps unplatformed repositories last', () => {
    const groups = groupRepositoriesByPlatform([
      { id: 'other', fullName: 'org/other-repo' },
      { id: 'gitlab', fullName: 'org/gitlab-repo', platform: 'gitlab' },
    ]);

    expect(groups.map(group => group.heading)).toEqual([
      CODE_REVIEW_PLATFORM_CAPABILITIES.gitlab.label,
      'Other',
    ]);
  });

  it('renders the canonical platform groups when grouped', () => {
    const markup = renderToStaticMarkup(
      createElement(RepositoryCombobox, {
        repositories,
        onValueChange: () => undefined,
        groupByPlatform: true,
      })
    );

    const expectedHeadings = [
      ...CODE_REVIEW_PLATFORMS.map(platform => CODE_REVIEW_PLATFORM_CAPABILITIES[platform].label),
      'Other',
    ];
    let previousIndex = -1;
    for (const heading of expectedHeadings) {
      const headingTag = `<h3>${heading}</h3>`;
      const index = markup.indexOf(headingTag);
      expect(index).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
  });
});
