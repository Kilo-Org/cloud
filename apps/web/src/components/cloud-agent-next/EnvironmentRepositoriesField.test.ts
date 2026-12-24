/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so mocked modules are required after the mocks register. */
import { act } from 'react';
import * as React from 'react';
import type { ReactElement, ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import type { EnvironmentRepository } from '@/hooks/useCloudAgentEnvironments';
import type { EnvironmentRepositoryChoice } from '@/hooks/useEnvironmentRepositoryChoices';
import type * as EnvironmentRepositoriesFieldModule from './EnvironmentRepositoriesField';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

Object.assign(globalThis, { React });

let mockChoices: EnvironmentRepositoryChoice[] = [];
let mockChoicesLoading = false;
let mockChoicesError = false;
const mockPopoverContentWhileClosed = jest.fn((_children: ReactNode) => undefined);
const mockUseEnvironmentRepositoryChoicesState = jest.fn((_organizationId: string | undefined) => ({
  choices: mockChoices,
  isLoading: mockChoicesLoading,
  isError: mockChoicesError,
}));

jest.mock('@/hooks/useEnvironmentRepositoryChoices', () => ({
  useEnvironmentRepositoryChoicesState: (organizationId: string | undefined) =>
    mockUseEnvironmentRepositoryChoicesState(organizationId),
  useEnvironmentRepositoryChoices: () => mockChoices,
}));

jest.mock('@/hooks/useCloudAgentEnvironments', () => ({
  useCloudAgentEnvironmentsForOwner: () => ({ data: [], isLoading: false, isError: false }),
}));

jest.mock('@/components/ui/popover', () => {
  const react = jest.requireActual<typeof React>('react');
  type PopoverContextValue = { open: boolean; onOpenChange?: (open: boolean) => void };
  const PopoverContext = react.createContext<PopoverContextValue>({ open: false });

  const Popover = ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: ReactNode;
  }) => react.createElement(PopoverContext.Provider, { value: { open, onOpenChange } }, children);

  const PopoverTrigger = ({ children }: { children: ReactElement<{ onClick?: () => void }> }) => {
    const context = react.useContext(PopoverContext);
    return react.cloneElement(children, {
      onClick: () => context.onOpenChange?.(!context.open),
    });
  };

  const PopoverContent = ({ children }: { children?: ReactNode }) => {
    const context = react.useContext(PopoverContext);
    if (!context.open) {
      mockPopoverContentWhileClosed(children ?? null);
      return null;
    }
    return react.createElement('div', { 'data-testid': 'popover-content' }, children);
  };

  return { Popover, PopoverTrigger, PopoverContent };
});

jest.mock('@/components/ui/command', () => {
  const react = jest.requireActual<typeof React>('react');
  const block = ({ children }: { children?: ReactNode }) =>
    react.createElement('div', null, children);
  return {
    Command: block,
    CommandEmpty: block,
    CommandList: block,
    CommandInput: () => react.createElement('input'),
    CommandItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) =>
      react.createElement('button', { type: 'button', onClick: onSelect }, children),
  };
});

const { EnvironmentRepositoriesField, EnvironmentRepositoryChips } =
  require('./EnvironmentRepositoriesField') as typeof EnvironmentRepositoriesFieldModule;

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: typeof globalThis & {
      HTMLElement: typeof HTMLElement;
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
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );

  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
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
    cleanup: () => {
      Object.assign(globalThis, previous);
    },
  };
}

function mount(element: React.ReactElement): {
  container: HTMLElement;
  rerender: (element: React.ReactElement) => void;
  cleanup: () => void;
} {
  const dom = installLinkedomDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(element);
  });

  return {
    container: dom.container,
    rerender: element => act(() => root.render(element)),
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

const selectedBitbucket = {
  platform: 'bitbucket',
  fullName: 'team/project',
  workspaceUuid: '123E4567-E89B-12D3-A456-426614174000',
  repositoryUuid: '123E4567-E89B-12D3-A456-426614174001',
} as const satisfies EnvironmentRepository;
const gitlabChoiceRepository = {
  platform: 'gitlab',
  projectPath: 'group/tool',
} as const satisfies EnvironmentRepository;
const bitbucketChoiceRepository = {
  platform: 'bitbucket',
  fullName: 'team/project-old-name',
  workspaceUuid: '123e4567-e89b-12d3-a456-426614174000',
  repositoryUuid: '123e4567-e89b-12d3-a456-426614174001',
} as const satisfies EnvironmentRepository;

const choices: EnvironmentRepositoryChoice[] = [
  {
    platform: 'github',
    label: 'acme/web',
    repository: { platform: 'github', fullName: 'acme/web' },
  },
  { platform: 'gitlab', label: 'group/tool', repository: gitlabChoiceRepository },
  { platform: 'bitbucket', label: 'team/project-old-name', repository: bitbucketChoiceRepository },
];

const repositories: EnvironmentRepository[] = [
  { platform: 'github', fullName: 'Acme/Web' },
  selectedBitbucket,
];

let mounted: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  mockChoices = choices;
  mockChoicesLoading = false;
  mockChoicesError = false;
  mockUseEnvironmentRepositoryChoicesState.mockClear();
  mockPopoverContentWhileClosed.mockClear();
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

describe('AddRepositoryPicker', () => {
  test('does not query choices or build items while closed and across parent re-renders', () => {
    const onChange = jest.fn();
    mounted = mount(
      React.createElement(EnvironmentRepositoriesField, {
        organizationId: 'org-1',
        repositories,
        onChange,
      })
    );
    expect(mockUseEnvironmentRepositoryChoicesState).not.toHaveBeenCalled();
    expect(mounted.container.querySelector('[data-testid="popover-content"]')).toBeNull();
    expect(findButton(mounted.container, 'group/tool')).toBeUndefined();
    // Keep the picker as popover content while closed so Radix Presence can run the
    // exit animation instead of emptying the popover shell on close.
    expect(mockPopoverContentWhileClosed).toHaveBeenCalled();
    expect(React.isValidElement(mockPopoverContentWhileClosed.mock.calls.at(-1)?.[0])).toBe(true);

    mounted.rerender(
      React.createElement(EnvironmentRepositoriesField, {
        organizationId: 'org-1',
        repositories: [...repositories],
        onChange,
      })
    );
    expect(mockUseEnvironmentRepositoryChoicesState).not.toHaveBeenCalled();
    expect(mounted.container.querySelector('[data-testid="popover-content"]')).toBeNull();
  });

  test('loads choices on open, excludes selected repositories, and adds on select', () => {
    const onChange = jest.fn();
    mounted = mount(
      React.createElement(EnvironmentRepositoriesField, {
        organizationId: 'org-1',
        repositories,
        onChange,
      })
    );

    click(findButton(mounted.container, 'Add repository'));
    expect(mockUseEnvironmentRepositoryChoicesState).toHaveBeenCalledTimes(1);
    expect(mockUseEnvironmentRepositoryChoicesState).toHaveBeenCalledWith('org-1');

    // The selected GitHub repository (case-insensitive path) and Bitbucket repository
    // (case-insensitive UUID pair) are excluded; the unselected GitLab choice remains.
    expect(findButton(mounted.container, 'acme/web')).toBeUndefined();
    expect(findButton(mounted.container, 'team/project-old-name')).toBeUndefined();
    const gitlabButton = findButton(mounted.container, 'group/tool');
    expect(gitlabButton).toBeDefined();

    click(gitlabButton);
    expect(onChange).toHaveBeenCalledWith([...repositories, gitlabChoiceRepository]);
    expect(mounted.container.querySelector('[data-testid="popover-content"]')).toBeNull();
    // Closing after a selection still hands the picker to popover content for the
    // exit animation rather than emptying the shell synchronously.
    expect(React.isValidElement(mockPopoverContentWhileClosed.mock.calls.at(-1)?.[0])).toBe(true);
  });

  test('chips variant also waits for open before querying choices', () => {
    const onChange = jest.fn();
    mounted = mount(
      React.createElement(EnvironmentRepositoryChips, {
        organizationId: undefined,
        repositories,
        onChange,
      })
    );
    expect(mockUseEnvironmentRepositoryChoicesState).not.toHaveBeenCalled();

    click(findButton(mounted.container, 'Add repository'));
    expect(mockUseEnvironmentRepositoryChoicesState).toHaveBeenCalledTimes(1);
    expect(mockUseEnvironmentRepositoryChoicesState).toHaveBeenCalledWith(undefined);
    expect(findButton(mounted.container, 'acme/web')).toBeUndefined();
    expect(findButton(mounted.container, 'group/tool')).toBeDefined();
  });

  test('shows a loading row and withholds the empty message while choices load', () => {
    mockChoices = [];
    mockChoicesLoading = true;
    mounted = mount(
      React.createElement(EnvironmentRepositoriesField, {
        organizationId: 'org-1',
        repositories,
        onChange: jest.fn(),
      })
    );

    click(findButton(mounted.container, 'Add repository'));
    expect(mounted.container.textContent).toContain('Loading repositories...');
    expect(mounted.container.textContent).not.toContain('No repositories match your search');
  });

  test('shows an error row instead of the empty message when choices fail to load', () => {
    mockChoices = [];
    mockChoicesError = true;
    mounted = mount(
      React.createElement(EnvironmentRepositoriesField, {
        organizationId: 'org-1',
        repositories,
        onChange: jest.fn(),
      })
    );

    click(findButton(mounted.container, 'Add repository'));
    expect(mounted.container.textContent).toContain('Failed to load repositories');
    expect(mounted.container.textContent).not.toContain('No repositories match your search');
  });
});
