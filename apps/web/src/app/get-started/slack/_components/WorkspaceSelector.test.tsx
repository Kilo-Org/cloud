import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import type { WorkspaceSelection } from './types';

// @swc/jest compiles JSX with the classic runtime, and WorkspaceSelector imports
// no React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

type LinkedomWindow = typeof globalThis & {
  Event: typeof Event;
  MouseEvent: typeof MouseEvent;
  HTMLElement: typeof HTMLElement;
  Element: typeof Element;
  Node: typeof Node;
  KeyboardEvent?: typeof KeyboardEvent;
};

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: LinkedomWindow;
    document: Document;
  };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('WorkspaceSelector test root missing');
  return {
    window,
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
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
        ({
          children,
          initial: _initial,
          animate: _animate,
          exit: _exit,
          whileHover: _whileHover,
          whileTap: _whileTap,
          ...rest
        }: React.HTMLAttributes<HTMLDivElement> & {
          initial?: unknown;
          animate?: unknown;
          exit?: unknown;
          whileHover?: unknown;
          whileTap?: unknown;
        }) =>
          React.createElement('div', rest, children),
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

function dispatchKey(target: Element, key: string) {
  const KeyboardEventCtor = dom.window.KeyboardEvent;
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

  it('announces creation errors and associates them with the workspace name input', async () => {
    const { createRoot } = await import('react-dom/client');
    const { WorkspaceSelector } = await import('./WorkspaceSelector');
    root = createRoot(dom.container);

    await act(async () => {
      root?.render(createElement(WorkspaceSelector, { onSelect: () => {} }));
    });

    const trigger = Array.from(dom.container.querySelectorAll('h3')).find(element =>
      element.textContent?.includes('Create New Organization')
    );
    expect(trigger).toBeTruthy();

    await act(async () => {
      (trigger as HTMLElement | undefined)?.click();
    });

    const form = dom.container.querySelector('form');
    const input = dom.container.querySelector('#org-name');
    expect(form).toBeTruthy();
    expect(input?.getAttribute('aria-invalid')).toBeNull();
    expect(input?.getAttribute('aria-describedby')).toBeNull();

    await act(async () => {
      form!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });

    const alert = dom.container.querySelector('[role="alert"]');
    expect(alert?.id).toBe('org-name-error');
    expect(alert?.textContent).toContain('Please enter a workspace name');
    const errorInput = dom.container.querySelector('#org-name');
    expect(errorInput?.getAttribute('aria-invalid')).toBe('true');
    expect(errorInput?.getAttribute('aria-describedby')).toBe('org-name-error');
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
