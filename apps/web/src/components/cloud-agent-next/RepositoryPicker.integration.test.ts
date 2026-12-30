/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist jest.mock above imports, so components load after mocks register. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { UseQueryOptions } from '@tanstack/react-query';
import type * as ReactQueryModule from '@tanstack/react-query';
import type * as JotaiModule from 'jotai';
import type { NewSessionPanel as NewSessionPanelComponent } from './NewSessionPanel';

Object.assign(globalThis, { React });

if (typeof globalThis.ResizeObserver === 'undefined') {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
}
if (typeof globalThis.requestAnimationFrame === 'undefined') {
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: () => 0,
  });
}
if (typeof globalThis.cancelAnimationFrame === 'undefined') {
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    value: () => {},
  });
}

type TestRepository = {
  id: string;
  name: string;
  fullName: string;
  private: boolean;
  platformIntegrationId?: string;
  platformAccountLogin?: string;
};

let mockRepositories: TestRepository[] = [];
const mockStorage = new Map<string, string>();

function mockCreateTrpc(path: string[] = []): unknown {
  return new Proxy(function () {}, {
    get(_target, property) {
      if (typeof property !== 'string' || property === 'then') return undefined;
      if (property === 'queryOptions') {
        return (input?: unknown) => ({
          __testKind: path.join('.'),
          queryKey: [path.join('.')],
          input,
        });
      }
      if (property === 'mutationOptions') {
        return () => ({ __testKind: path.join('.') });
      }
      if (property === 'queryKey') return () => [path.join('.')];
      return mockCreateTrpc([...path, property]);
    },
  });
}

const emptyList: never[] = [];
function mockQueryResult(options: UseQueryOptions & { __testKind?: string }) {
  const kind = options.__testKind ?? '';
  const base = {
    data: undefined as unknown,
    isLoading: false,
    isPending: false,
    isError: false,
    isFetching: false,
    isRefetching: false,
    error: null,
    refetch: jest.fn(async () => ({ data: undefined })),
  };
  if (kind.endsWith('checkEligibility')) {
    return { ...base, data: { isEligible: true, accessLevel: 'full', balance: 0 } };
  }
  if (kind.endsWith('listGitHubRepositories')) {
    return {
      ...base,
      data: { repositories: mockRepositories, integrationInstalled: true },
    };
  }
  if (kind.endsWith('listGitLabRepositories')) {
    return { ...base, data: { repositories: emptyList, integrationInstalled: true } };
  }
  if (kind.endsWith('listBitbucketRepositories')) {
    return { ...base, data: { status: 'unavailable', repositories: emptyList } };
  }
  if (kind.endsWith('bitbucket.getStatus')) {
    return { ...base, data: { status: 'unavailable' } };
  }
  if (kind.endsWith('recentRepositories')) {
    return { ...base, data: { repositories: emptyList } };
  }
  if (kind.endsWith('cloudAgentNext.getSandboxSelectionOptions')) {
    return {
      ...base,
      data: {
        enabled: false,
        defaultDestination: {
          provider: { id: 'cloudflare-containers', account: 'kilo' },
          instanceType: 'standard-3',
        },
        options: [],
      },
    };
  }
  if (kind === 'computeBilling.rates') {
    return { ...base, data: [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }] };
  }
  if (kind === 'computeBilling.containerPolicy') {
    return { ...base, isError: true };
  }
  if (kind === 'cloudEnvironments.list') {
    return { ...base, data: [], isError: false };
  }
  return base;
}

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<typeof ReactQueryModule>('@tanstack/react-query');
  return {
    ...actual,
    useQuery: (options: UseQueryOptions & { __testKind?: string }) => mockQueryResult(options),
    useMutation: () => ({ mutateAsync: jest.fn(async () => undefined), isPending: false }),
    useQueryClient: () => ({
      setQueryData: jest.fn(),
      invalidateQueries: jest.fn(),
      query: jest.fn(async () => ({ status: 'unavailable', repositories: [] })),
    }),
  };
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockCreateTrpc(),
  useRawTRPCClient: () => ({}),
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/cloud',
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/components/cloud-agent/store/session-form-atoms', () => {
  const jotai = jest.requireActual<typeof JotaiModule>('jotai');
  return {
    selectedProfileIdAtom: jotai.atom(null),
    resetSessionFormAtom: jotai.atom(null),
  };
});

jest.mock('./local-sessions/LocalSessionsProvider', () => ({
  useLocalSessions: () => ({
    localSessions: [],
    restored: true,
    createLocalSession: () => 'local-session-1',
    retryLocalSession: () => null,
    discardLocalSession: () => {},
    discardedPrompt: 'Describe the task',
    clearDiscardedPrompt: () => {},
    settleLocalSessions: () => {},
  }),
}));

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMetadata: () => ({ data: [] }),
  useCombinedProfileMetadata: () => ({ data: undefined }),
  useProfiles: () => ({ data: [], isLoading: false, error: null, refetch: jest.fn() }),
  useCombinedProfiles: () => ({
    data: undefined,
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
  useProfileAgents: () => ({ data: [] }),
  useProfileKiloCommands: () => ({ data: [] }),
  useRepoBindings: () => ({ data: [] }),
}));

jest.mock('@/hooks/useRefreshRepositories', () => ({
  useRefreshRepositories: () => ({ refresh: jest.fn(), isRefreshing: false }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationDefaults: () => ({ data: undefined }),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => ({
    data: {
      data: [
        {
          id: 'model-1',
          name: 'Model One',
          isFree: true,
          mayTrainOnYourPrompts: false,
          hasUserByokAvailable: false,
          opencode: { variants: {} },
        },
      ],
    },
    isLoading: false,
    error: null,
  }),
}));
jest.mock('@/lib/hooks/use-model-preferences', () => ({
  useModelPreferences: () => ({
    lastSelected: null,
    isLoading: false,
    setLastSelected: jest.fn(),
  }),
}));
jest.mock('@/lib/localStorage', () => ({
  safeLocalStorage: {
    getItem: (key: string) => mockStorage.get(key) ?? null,
    setItem: (key: string, value: string) => mockStorage.set(key, value),
    removeItem: (key: string) => mockStorage.delete(key),
  },
}));
jest.mock('@cloud-agent-shared', () => ({ commandsOrDefault: () => [] }), { virtual: true });
jest.mock('@kilocode/cloud-agent-sdk/message-id', () => ({
  generateMessageId: () => 'message-1',
}));

jest.mock('@/components/SetPageTitle', () => ({ SetPageTitle: () => null }));
jest.mock('./CloudAgentModeCombobox', () => ({
  CloudAgentModeCombobox: () => null,
}));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: () => null,
}));
jest.mock('@/components/shared/VariantCombobox', () => ({ VariantCombobox: () => null }));
jest.mock('@/components/shared/InsufficientBalanceBanner', () => ({
  InsufficientBalanceBanner: () => null,
}));
jest.mock('@/components/cloud-agent/ProfilePickerPopover', () => ({
  ProfilePickerPopover: () => null,
}));
jest.mock('./BrowseCommandsDialog', () => ({ BrowseCommandsDialog: () => null }));
jest.mock('./MobileToolbarPopover', () => ({ MobileToolbarPopover: () => null }));
jest.mock('./MobileSidebarToggle', () => ({ MobileSidebarToggle: () => null }));
jest.mock('./AttachmentPreviewStrip', () => ({ AttachmentPreviewStrip: () => null }));
jest.mock('./RepositoryEnvironmentChip', () => ({
  RepositoryEnvironmentChip: () => null,
}));
jest.mock('./RepositoryProviderOnboardingPanel', () => ({
  RepositoryProviderOnboardingPanel: () => null,
}));
jest.mock('@radix-ui/react-popover', () => ({ Arrow: () => null }));

jest.mock('@/components/ui/popover', () => {
  const react = jest.requireActual<typeof React>('react');
  type PopoverContextValue = {
    open: boolean;
    toggle: () => void;
    setOpen: (open: boolean) => void;
  };
  const PopoverContext = react.createContext<PopoverContextValue>({
    open: false,
    toggle: () => {},
    setOpen: () => {},
  });

  const Popover = ({
    open: controlledOpen,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }) => {
    const [uncontrolledOpen, setUncontrolledOpen] = react.useState(false);
    const open = controlledOpen ?? uncontrolledOpen;
    const setOpen = (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    };
    return react.createElement(
      PopoverContext.Provider,
      { value: { open, toggle: () => setOpen(!open), setOpen } },
      children
    );
  };

  const PopoverTrigger = ({
    children,
  }: {
    children: React.ReactElement<{ onClick?: () => void }>;
  }) => {
    const context = react.useContext(PopoverContext);
    return react.cloneElement(children, {
      onClick: () => {
        children.props.onClick?.();
        context.toggle();
      },
    });
  };

  const PopoverContent = ({ children }: { children?: React.ReactNode }) => {
    const context = react.useContext(PopoverContext);
    return context.open ? react.createElement('div', null, children) : null;
  };

  const PopoverAnchor = ({ children }: { children?: React.ReactNode }) => children;

  return { Popover, PopoverTrigger, PopoverContent, PopoverAnchor };
});

type LinkedomParseHtml = (html: string) => { window: typeof globalThis; document: Document };
function installLinkedomDom(): {
  cleanup: () => void;
  container: HTMLElement;
  document: Document;
} {
  const requireFromHere = createRequire(__filename);
  const { parseHTML } = requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  if (!('scrollIntoView' in window.HTMLElement.prototype)) {
    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: () => {},
    });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as unknown as HTMLElement,
    document,
    cleanup: () => Object.assign(globalThis, previous),
  };
}

type Fiber = {
  type: unknown;
  memoizedProps?: Record<string, unknown>;
  child?: Fiber | null;
  sibling?: Fiber | null;
};
function walkFiber(fiber: Fiber | null | undefined, visit: (fiber: Fiber) => void) {
  if (!fiber) return;
  visit(fiber);
  walkFiber(fiber.child, visit);
  walkFiber(fiber.sibling, visit);
}
function rootFiber(container: HTMLElement): Fiber | undefined {
  const reactKey = Object.keys(container).find(key => key.startsWith('__reactContainer'));
  if (!reactKey) return undefined;
  const host = (container as unknown as Record<string, { stateNode?: { current?: Fiber } }>)[
    reactKey
  ];
  return host?.stateNode?.current;
}

let NewSessionPanel: typeof NewSessionPanelComponent;

beforeAll(async () => {
  ({ NewSessionPanel } = await import('./NewSessionPanel'));
});

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function pressPickerKey(container: HTMLElement, key: string): void {
  let handler: ((event: unknown) => void) | undefined;
  walkFiber(rootFiber(container), fiber => {
    if (typeof fiber.memoizedProps?.onKeyDownCapture === 'function') {
      handler = fiber.memoizedProps.onKeyDownCapture as (event: unknown) => void;
    }
  });
  if (!handler) throw new Error('Repository picker key handler missing');
  act(() => {
    handler?.({
      key,
      nativeEvent: { isComposing: false },
      preventDefault: () => {},
      stopPropagation: () => {},
    });
  });
}

function setRepositorySearch(container: HTMLElement, value: string): void {
  let handler: ((value: string) => void) | undefined;
  walkFiber(rootFiber(container), fiber => {
    if (
      fiber.memoizedProps?.placeholder === 'Search repositories...' &&
      typeof fiber.memoizedProps.onValueChange === 'function'
    ) {
      handler = fiber.memoizedProps.onValueChange as (value: string) => void;
    }
  });
  if (!handler) throw new Error('Repository search handler missing');
  act(() => handler?.(value));
}

function createRepositories(count: number): TestRepository[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `repo-${index}`,
    name: `repository-${String(index).padStart(4, '0')}`,
    fullName: `acme/repository-${String(index).padStart(4, '0')}`,
    private: false,
    platformIntegrationId: 'integration-1',
  }));
}

describe('NewSessionPanel repository picker integration', () => {
  let dom: ReturnType<typeof installLinkedomDom>;
  let root: Root;

  beforeEach(() => {
    mockRepositories = createRepositories(800);
    mockStorage.clear();
    dom = installLinkedomDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    dom.cleanup();
  });

  async function openPicker(): Promise<HTMLButtonElement> {
    act(() => root.render(createElement(NewSessionPanel)));
    await settle();
    const trigger = Array.from(dom.container.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'Repository'
    );
    if (!trigger) throw new Error('Repository trigger missing');
    act(() => trigger.click());
    await settle();
    return trigger;
  }

  it('mounts a bounded window and filters the complete catalog on search', async () => {
    await openPicker();
    const mountedRows = dom.container.querySelectorAll('[cmdk-item]');
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(40);
    expect(mountedRows.length).toBeLessThan(mockRepositories.length / 10);

    setRepositorySearch(dom.container, 'repository-0799');
    expect(dom.container.textContent).toContain('acme/repository-0799');
    expect(dom.container.querySelectorAll('[cmdk-item]').length).toBe(1);
  });

  it('moves keyboard selection across the virtual window boundary and selects', async () => {
    await openPicker();
    for (let index = 0; index < 25; index += 1) {
      pressPickerKey(dom.container, 'ArrowDown');
    }
    expect(dom.container.textContent).toContain('acme/repository-0025');
    pressPickerKey(dom.container, 'Enter');
    await settle();
    const triggerText = Array.from(dom.container.querySelectorAll('button'), button =>
      button.textContent?.trim()
    );
    expect(triggerText).toContain('acme/repository-0025');
  });
});
