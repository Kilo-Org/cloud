import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import type { WorkspaceSelection } from './types';

// @swc/jest compiles JSX with the classic runtime, and WorkspaceSelector imports
// no React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

const mockState = {
  organizations: [
    {
      organizationId: '00000000-0000-4000-8000-000000000001',
      organizationName: 'Acme Engineering',
      memberCount: 2,
      role: 'owner',
    },
  ],
};

jest.mock('@kilocode/organization-entitlement', () => ({
  ORGANIZATION_TRIAL_DURATION_DAYS: 21,
}));

jest.mock('@/components/ui/card', () => {
  const element =
    (tag: string) =>
    ({ children, ...props }: { children?: React.ReactNode } & Record<string, unknown>) =>
      createElement(tag, props, children);
  return {
    Card: element('div'),
    CardContent: element('div'),
    CardDescription: element('p'),
    CardTitle: element('h3'),
  };
});

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) =>
    createElement('button', props, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => createElement('input', props),
}));

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => children ?? null,
  motion: new Proxy(
    {},
    {
      get:
        () =>
        ({ children }: { children?: React.ReactNode }) =>
          children ?? null,
    }
  ),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useCreateOrganization: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      list: { queryOptions: () => ({ queryKey: ['organizations'] }) },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mockState.organizations, isLoading: false }),
}));

type LocalWindow = typeof globalThis & {
  KeyboardEvent?: typeof KeyboardEvent;
};

function dispatchKey(target: Element, key: string) {
  const KeyboardEventCtor = (dom.window as LocalWindow).KeyboardEvent;
  let event: Event;
  if (typeof KeyboardEventCtor === 'function') {
    event = new KeyboardEventCtor('keydown', { key, bubbles: true, cancelable: true });
  } else {
    event = new dom.window.Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'key', { value: key });
  }
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('WorkspaceSelector', () => {
  let root: Root | undefined;

  beforeEach(() => {
    mockState.organizations = [
      {
        organizationId: '00000000-0000-4000-8000-000000000001',
        organizationName: 'Acme Engineering',
        memberCount: 2,
        role: 'owner',
      },
    ];
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = undefined;
    }
  });

  async function renderSelector(onSelect: (selection: WorkspaceSelection) => void) {
    const { createRoot } = await import('react-dom/client');
    const { WorkspaceSelector } = await import('./WorkspaceSelector');
    root = createRoot(dom.container);
    act(() => {
      root?.render(createElement(WorkspaceSelector, { onSelect }));
    });
    return Array.from(dom.container.querySelectorAll<HTMLElement>('[role="button"]'));
  }

  it('renders the trial length from the shared entitlement constant', async () => {
    const { WorkspaceSelector } = await import('./WorkspaceSelector');
    const html = renderToStaticMarkup(
      createElement(WorkspaceSelector, { onSelect: () => {} })
    ).replace(/<!--.*?-->/g, '');

    expect(html).toContain('Share Kilo for Slack with your team. Starts with a 21-day free trial');
    expect(html).not.toContain('14-day');
  });

  it('exposes every selectable workspace card as a keyboard-focusable button', async () => {
    const cards = await renderSelector(() => {});

    expect(cards).toHaveLength(3);
    for (const card of cards) {
      expect(card.getAttribute('role')).toBe('button');
      expect(card.getAttribute('tabindex')).toBe('0');
    }
    expect(cards[0]?.textContent).toContain('Personal Account');
    expect(cards[1]?.textContent).toContain('Acme Engineering');
    expect(cards[2]?.textContent).toContain('Create New Organization');
  });

  it('keeps pointer selection working for the personal and organization cards', async () => {
    const selections: WorkspaceSelection[] = [];
    const cards = await renderSelector(selection => selections.push(selection));

    act(() => {
      cards[0]?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    act(() => {
      cards[1]?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });

    expect(selections).toEqual([
      { type: 'user' },
      {
        type: 'org',
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Acme Engineering',
      },
    ]);
  });

  it('selects the personal account with Enter and the organization with Space', async () => {
    const selections: WorkspaceSelection[] = [];
    const cards = await renderSelector(selection => selections.push(selection));

    const enterEvent = dispatchKey(cards[0]!, 'Enter');
    const spaceEvent = dispatchKey(cards[1]!, ' ');

    expect(enterEvent.defaultPrevented).toBe(true);
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(selections).toEqual([
      { type: 'user' },
      {
        type: 'org',
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Acme Engineering',
      },
    ]);
  });

  it('opens the create-organization form with Enter and Space while preventing scrolling', async () => {
    await renderSelector(() => {});
    let cards = Array.from(dom.container.querySelectorAll<HTMLElement>('[role="button"]'));
    expect(cards).toHaveLength(3);

    expect(dispatchKey(cards[2]!, ' ').defaultPrevented).toBe(true);
    await act(async () => {});
    expect(dom.container.querySelector('#org-name')).not.toBeNull();

    const cancel = Array.from(dom.container.querySelectorAll('button')).find(
      button => button.textContent === 'Cancel'
    );
    act(() => {
      cancel?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await act(async () => {});

    cards = Array.from(dom.container.querySelectorAll<HTMLElement>('[role="button"]'));
    expect(dispatchKey(cards[2]!, 'Enter').defaultPrevented).toBe(true);
    await act(async () => {});
    expect(dom.container.querySelector('#org-name')).not.toBeNull();
  });

  it('ignores unrelated keys on the workspace cards', async () => {
    const selections: WorkspaceSelection[] = [];
    const cards = await renderSelector(selection => selections.push(selection));

    const event = dispatchKey(cards[0]!, 'a');

    expect(event.defaultPrevented).toBe(false);
    expect(selections).toEqual([]);
  });
});
