/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so mocked modules are required after the mocks register. */
import { act } from 'react';
import * as React from 'react';
import type { ReactNode } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import type {
  EnvironmentRepositoryChoice,
  EnvironmentRepositoryChoicesState,
} from '@/hooks/useEnvironmentRepositoryChoices';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';

Object.assign(globalThis, { React });

let mockChoices: EnvironmentRepositoryChoice[] = [];
let mockLoading = false;
let mockError = false;
const mockRefetch = jest.fn();
type RepoChoicesHook = (organizationId?: string) => EnvironmentRepositoryChoicesState;
const mockChoicesHook = jest.fn<RepoChoicesHook>(() => ({
  choices: mockChoices,
  isLoading: mockLoading,
  isError: mockError,
  refetch: mockRefetch,
}));

jest.mock('@/hooks/useEnvironmentRepositoryChoices', () => ({
  useEnvironmentRepositoryChoices: (organizationId?: string) => mockChoicesHook(organizationId),
}));

jest.mock('@/components/ui/popover', () => {
  const react = jest.requireActual<typeof React>('react');
  const PopoverContext = react.createContext<{ open: boolean; setOpen: (open: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  const Popover = ({
    children,
    open: controlledOpen,
    onOpenChange,
  }: {
    children?: ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) => {
    const [uncontrolledOpen, setUncontrolledOpen] = react.useState(false);
    const open = controlledOpen ?? uncontrolledOpen;
    const setOpen = (next: boolean) => {
      if (onOpenChange) onOpenChange(next);
      else setUncontrolledOpen(next);
    };
    return react.createElement(PopoverContext.Provider, { value: { open, setOpen } }, children);
  };
  const PopoverTrigger = ({ children }: { children?: ReactNode }) => {
    const { open, setOpen } = react.useContext(PopoverContext);
    return react.createElement(
      react.Fragment,
      null,
      react.cloneElement(children as React.ReactElement<{ onClick?: () => void }>, {
        onClick: () => setOpen(!open),
      })
    );
  };
  const PopoverContent = ({ children }: { children?: ReactNode }) => {
    const { open } = react.useContext(PopoverContext);
    return open ? react.createElement(react.Fragment, null, children) : null;
  };
  return { Popover, PopoverTrigger, PopoverContent };
});

jest.mock('@/components/ui/command', () => {
  const react = jest.requireActual<typeof React>('react');
  const content = ({ children }: { children?: ReactNode }) =>
    react.createElement('div', null, children);
  return {
    Command: content,
    CommandEmpty: content,
    CommandList: content,
    CommandInput: () => react.createElement('input'),
    CommandItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) =>
      react.createElement('button', { type: 'button', onClick: onSelect }, children),
  };
});

type LinkedomModule = {
  parseHTML: (
    html: string,
    options: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout; location: URL }
  ) => {
    window: typeof globalThis & {
      HTMLElement: typeof HTMLElement;
      HTMLInputElement: typeof HTMLInputElement;
      HTMLButtonElement: typeof HTMLButtonElement;
      Element: typeof Element;
      Node: typeof Node;
      Text: typeof Text;
      Comment: typeof Comment;
      DocumentFragment: typeof DocumentFragment;
      Document: typeof Document;
      SVGElement: typeof SVGElement;
      Event: typeof Event;
      CustomEvent: typeof CustomEvent;
      navigator: Navigator;
    };
    document: Document;
  };
};

const requireFromHere = createRequire(__filename);

function loadLinkedom(): LinkedomModule {
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  return requireFromNext('linkedom') as LinkedomModule;
}

function installLinkedomDom(): { cleanup: () => void; container: HTMLElement } {
  const { parseHTML } = loadLinkedom();
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: new URL('https://example.test/') }
  );
  document.oninput = null;
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Comment: globalThis.Comment,
    DocumentFragment: globalThis.DocumentFragment,
    Document: globalThis.Document,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    getComputedStyle: (() => ({ animationName: 'none' })) as unknown as typeof getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as unknown as HTMLElement,
    cleanup: () => Object.assign(globalThis, previous),
  };
}

const bootstrapDom = installLinkedomDom();
const { EnvironmentRepositoriesField } = require('./EnvironmentRepositoriesField') as {
  EnvironmentRepositoriesField: React.ComponentType<{
    organizationId?: string;
    repositories: Array<{ platform: 'github'; fullName: string }>;
    onChange: (repositories: Array<{ platform: 'github'; fullName: string }>) => void;
  }>;
};
bootstrapDom.cleanup();

function mount(element: React.ReactElement): { container: HTMLElement; cleanup: () => void } {
  const dom = installLinkedomDom();
  const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(element);
  });
  return {
    container: dom.container,
    cleanup: () => {
      act(() => {
        root.unmount();
      });
      dom.cleanup();
    },
  };
}

function findButton(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(button =>
    button.textContent?.includes(text)
  ) as HTMLButtonElement | undefined;
}

function click(element: Element | null | undefined): void {
  if (!element) throw new Error('element not found');
  act(() => {
    (element as HTMLElement).click();
  });
}

const repositories = [{ platform: 'github' as const, fullName: 'Kilo-Org/current' }];

beforeEach(() => {
  mockChoices = [
    {
      platform: 'github',
      label: 'Kilo-Org/new-repo',
      repository: { platform: 'github', fullName: 'Kilo-Org/new-repo' },
    },
  ];
  mockLoading = false;
  mockError = false;
  mockRefetch.mockClear();
  mockChoicesHook.mockClear();
});

describe('EnvironmentRepositoriesField add repository picker', () => {
  test('defers repository choices until the picker opens', () => {
    const mounted = mount(
      React.createElement(EnvironmentRepositoriesField, {
        organizationId: 'org-1',
        repositories,
        onChange: jest.fn(),
      })
    );
    try {
      expect(mockChoicesHook).not.toHaveBeenCalled();
      click(findButton(mounted.container, 'Add repository'));
      expect(mockChoicesHook).toHaveBeenCalledWith('org-1');
      expect(findButton(mounted.container, 'Kilo-Org/new-repo')).toBeDefined();
    } finally {
      mounted.cleanup();
    }
  });

  test('shows a loading state instead of the empty message while choices load', () => {
    mockChoices = [];
    mockLoading = true;
    const mounted = mount(
      React.createElement(EnvironmentRepositoriesField, {
        repositories,
        onChange: jest.fn(),
      })
    );
    try {
      click(findButton(mounted.container, 'Add repository'));
      expect(mounted.container.textContent).toContain('Loading repositories...');
      expect(mounted.container.textContent).not.toContain('No repositories match your search');
    } finally {
      mounted.cleanup();
    }
  });

  test('shows an error state and retries when choices fail to load', () => {
    mockChoices = [];
    mockError = true;
    const mounted = mount(
      React.createElement(EnvironmentRepositoriesField, {
        repositories,
        onChange: jest.fn(),
      })
    );
    try {
      click(findButton(mounted.container, 'Add repository'));
      expect(mounted.container.textContent).toContain('Failed to load repositories.');
      expect(mounted.container.textContent).not.toContain('No repositories match your search');
      const retry = findButton(mounted.container, 'Retry');
      click(retry);
      expect(mockRefetch).toHaveBeenCalledTimes(1);
    } finally {
      mounted.cleanup();
    }
  });
});
