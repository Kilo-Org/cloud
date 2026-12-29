/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked modules and the component are required after the mocks register. */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import {
  CODE_REVIEW_PLATFORMS,
  CODE_REVIEW_PLATFORM_CAPABILITIES,
} from '@kilocode/app-shared/code-review';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type * as RepositoryComboboxModule from './RepositoryCombobox';
import type { RepositoryOption } from './RepositoryCombobox';

Object.assign(globalThis, { React });

type MockProps = { children?: React.ReactNode; heading?: string };

let mockCommandGroupRenders = 0;

jest.mock('@/components/ui/popover', () => {
  const OpenContext = React.createContext<(() => void) | undefined>(undefined);
  return {
    Popover: ({ children, onOpenChange }: MockProps & { onOpenChange?: (open: boolean) => void }) =>
      createElement(OpenContext.Provider, { value: () => onOpenChange?.(true) }, children),
    PopoverTrigger: ({ children }: MockProps) => {
      const open = React.useContext(OpenContext);
      if (!React.isValidElement<{ onClick?: () => void }>(children)) return children;
      return React.cloneElement(children, { onClick: () => open?.() });
    },
    PopoverContent: ({ children }: MockProps) => createElement('div', null, children),
  };
});

jest.mock('@/components/ui/command', () => ({
  Command: ({ children }: MockProps) => createElement('div', null, children),
  CommandEmpty: ({ children }: MockProps) => createElement('div', null, children),
  CommandGroup: ({ children, heading }: MockProps) => {
    mockCommandGroupRenders += 1;
    return createElement(
      'div',
      null,
      heading ? createElement('h3', null, heading) : null,
      children
    );
  },
  CommandInput: () => null,
  CommandItem: ({ children }: MockProps) => createElement('div', null, children),
  CommandList: ({ children }: MockProps) => createElement('div', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: MockProps & React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', props, children),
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

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  return (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
}

describe('RepositoryCombobox platform grouping', () => {
  const repositories: RepositoryOption[] = [
    ...CODE_REVIEW_PLATFORMS.map((platform, index) => ({
      id: `${platform}-${index}`,
      fullName: `org/${platform}-repo`,
      platform,
    })),
    { id: 'other', fullName: 'org/other-repo' },
  ];

  let root: Root | undefined;
  let restoreDom: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    restoreDom?.();
    restoreDom = undefined;
    mockCommandGroupRenders = 0;
  });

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

  it('renders the canonical platform groups when grouped and skips closed list work', async () => {
    const parsed = installDom();
    const globals = globalThis as typeof globalThis & Record<string, unknown>;
    const names = [
      'window',
      'document',
      'HTMLElement',
      'Element',
      'Node',
      'Event',
      'IS_REACT_ACT_ENVIRONMENT',
    ];
    const previous = new Map(names.map(name => [name, globals[name]]));
    Object.assign(globals, {
      window: parsed.window,
      document: parsed.document,
      HTMLElement: parsed.window.HTMLElement,
      Element: parsed.window.Element,
      Node: parsed.window.Node,
      Event: parsed.window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    restoreDom = () => previous.forEach((value, name) => (globals[name] = value));
    const container = parsed.document.getElementById('root');
    if (!container) throw new Error('RepositoryCombobox test root missing');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(RepositoryCombobox, {
          repositories,
          onValueChange: () => undefined,
          groupByPlatform: true,
        })
      );
    });

    expect(mockCommandGroupRenders).toBe(0);
    expect(container.textContent).not.toContain(CODE_REVIEW_PLATFORM_CAPABILITIES.github.label);
    const trigger = container.querySelector<HTMLButtonElement>('button');
    if (!trigger) throw new Error('RepositoryCombobox trigger missing');
    await act(async () => {
      trigger.click();
    });

    expect(mockCommandGroupRenders).toBeGreaterThan(0);
    const expectedHeadings = [
      ...CODE_REVIEW_PLATFORMS.map(platform => CODE_REVIEW_PLATFORM_CAPABILITIES[platform].label),
      'Other',
    ];
    let previousIndex = -1;
    for (const heading of expectedHeadings) {
      const headingTag = `<h3>${heading}</h3>`;
      const index = container.innerHTML.indexOf(headingTag);
      expect(index).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
  });
});
