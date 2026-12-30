import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, type UseQueryOptions } from '@tanstack/react-query';
import type * as ReactQueryModule from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { createStore, Provider } from 'jotai';
import type * as JotaiModule from 'jotai';
import type { EnvironmentSummary } from '@kilocode/cloud-agent-profile';
import type { StackedWorkspaceSource } from './stacked-workspace-preparation';
import { stackedWorkspaceTargetAtom } from './store/stacked-workspace-atoms';
import { repositoryProviderOnboardingActiveAtom } from './store/new-session-availability-atom';
import type * as RepositoryPartitionsModule from './repository-partitions';
import type * as GitUtilsModule from './utils/git-utils';
import type { NewSessionPanel as NewSessionPanelComponent } from './NewSessionPanel';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

// The slash-command popover uses cmdk, which observes its list size and
// schedules frame callbacks.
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

const mockRouterPush = jest.fn();
const mockQueryOptions = jest.fn<(options: unknown) => void>();
const mockPartitionRepositories = jest.fn();
let mockDefaultCommands: { name: string; description?: string }[] = [];

jest.mock('./utils/git-utils', () => {
  const actual = jest.requireActual<typeof GitUtilsModule>('./utils/git-utils');
  return {
    ...actual,
    findAllGitPlatformUrlMatches: jest.fn((text: string) =>
      actual.findAllGitPlatformUrlMatches(text)
    ),
  };
});

jest.mock('./repository-partitions', () => {
  const actual = jest.requireActual<typeof RepositoryPartitionsModule>('./repository-partitions');
  return {
    ...actual,
    partitionRepositories: (...args: Parameters<typeof actual.partitionRepositories>) => {
      mockPartitionRepositories(...args);
      return actual.partitionRepositories(...args);
    },
  };
});
type MockModelPreferences = {
  lastSelected: { model: string; variant?: string } | null | undefined;
  isLoading: boolean;
  setLastSelected: jest.Mock;
};
let mockModelPreferences: MockModelPreferences = {
  lastSelected: null,
  isLoading: false,
  setLastSelected: jest.fn(),
};
let mockModelComboboxValue: string | undefined;
const mockStorage = new Map<string, string>();
const mockQueryClient = {
  setQueryData: jest.fn(),
  invalidateQueries: jest.fn(),
  fetchQuery: jest.fn(async () => ({ status: 'unavailable', repositories: [] })),
  query: jest.fn(async () => ({ status: 'unavailable', repositories: [] })),
};
const mockCreateLocalSession = jest.fn((_draft: unknown) => 'local-session-1');
const mockReleaseMutate = jest.fn(async (_input: unknown) => undefined);
let mockEligibility: { isEligible: boolean; accessLevel: 'full' | 'limited'; balance: number } = {
  isEligible: true,
  accessLevel: 'full',
  balance: 0,
};
let mockCombinedProfiles: unknown;
const mockProfileDetailsById = new Map<string, unknown>();
type MockProfileCollectionRequest = {
  hook: 'agents' | 'kiloCommands';
  profileId: string;
  organizationId?: string;
  enabled?: boolean;
};
const mockProfileCollectionRequests: MockProfileCollectionRequest[] = [];
let mockPersonalProfiles: unknown[] = [];
let mockRepoBindings: unknown[] = [];
let mockEnvironmentListFailed = true;
let mockGithubReposLoading = false;
let mockGithubReposPending = false;
let mockGithubReposError: Error | null = null;
let mockGitlabReposLoading = false;
let mockGitlabReposPending = false;
let mockBitbucketReposLoading = false;
let mockBitbucketReposPending = false;
let mockRecentReposLoading = false;
let mockRecentReposPending = false;
let mockGetStackedWorkspaceSource: (() => Promise<StackedWorkspaceSource>) | undefined;
let mockUploadUrlRequest:
  | { messageUuid: string; attachmentId: string; contentLength: number }
  | undefined;

const mockGetUploadUrl = jest.fn(
  async (input: { messageUuid: string; attachmentId: string; contentLength: number }) => {
    mockUploadUrlRequest = input;
    return {
      key: `${input.messageUuid}/handoff.txt`,
      signedUrl: 'https://uploads.test/handoff.txt',
    };
  }
);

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

const mockRepository = {
  id: 'repo-1',
  name: 'repo',
  fullName: 'acme/repo',
  private: false,
  platformIntegrationId: 'integration-1',
};
let mockRepositories = [mockRepository];
let mockGithubIntegrationInstalled = true;
let mockGitlabIntegrationInstalled = true;
let mockEnvironments: EnvironmentSummary[] = [];
let mockBillingMode: 'shadow' | 'paid' | undefined;
const emptyMockRepositories: never[] = [];

function mockQueryResult(options: { __testKind?: string }) {
  const kind = options.__testKind ?? '';
  mockQueryOptions(options);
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
    return { ...base, data: mockEligibility };
  }
  if (kind.endsWith('listGitHubRepositories')) {
    return {
      ...base,
      isLoading: mockGithubReposLoading,
      isPending: mockGithubReposPending || mockGithubReposLoading,
      error: mockGithubReposError,
      data: {
        repositories: mockRepositories,
        integrationInstalled: mockGithubIntegrationInstalled,
      },
    };
  }
  if (kind.endsWith('listGitLabRepositories')) {
    return {
      ...base,
      isLoading: mockGitlabReposLoading,
      isPending: mockGitlabReposPending || mockGitlabReposLoading,
      data: {
        repositories: emptyMockRepositories,
        integrationInstalled: mockGitlabIntegrationInstalled,
      },
    };
  }
  if (kind.endsWith('listBitbucketRepositories')) {
    return {
      ...base,
      isLoading: mockBitbucketReposLoading,
      isPending: mockBitbucketReposPending || mockBitbucketReposLoading,
      data: { status: 'unavailable', repositories: emptyMockRepositories },
    };
  }
  if (kind.endsWith('bitbucket.getStatus')) {
    return { ...base, data: { status: 'unavailable' } };
  }
  if (kind.endsWith('recentRepositories')) {
    return {
      ...base,
      isLoading: mockRecentReposLoading,
      isPending: mockRecentReposPending || mockRecentReposLoading,
      data: { repositories: emptyMockRepositories },
    };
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
    return mockBillingMode
      ? { ...base, data: { billingMode: mockBillingMode } }
      : { ...base, isError: true };
  }
  if (kind === 'cloudEnvironments.list') {
    return {
      ...base,
      data: mockEnvironmentListFailed ? undefined : mockEnvironments,
      isError: mockEnvironmentListFailed,
    };
  }
  return base;
}

function mockMutationResult(options: { __testKind?: string }) {
  const kind = options.__testKind ?? '';
  if (kind.endsWith('releasePendingUploads')) {
    return { mutateAsync: mockReleaseMutate, isPending: false };
  }
  if (kind.endsWith('getAttachmentUploadUrl')) {
    return { mutateAsync: mockGetUploadUrl, isPending: false };
  }
  return { mutateAsync: jest.fn(async () => undefined), isPending: false };
}

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<typeof ReactQueryModule>('@tanstack/react-query');
  return {
    ...actual,
    useQuery: (options: UseQueryOptions & { __testKind?: string }) =>
      mockGetStackedWorkspaceSource && options.queryKey[0] === 'stacked-workspace-source'
        ? actual.useQuery(options)
        : mockQueryResult(options),
    useMutation: (options: { __testKind?: string }) => mockMutationResult(options),
    useQueryClient: () => mockQueryClient,
  };
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockCreateTrpc(),
  useRawTRPCClient: () => ({
    organizations: {
      cloudAgentNext: { getStackedWorkspaceSource: { query: mockGetStackedWorkspaceSource } },
    },
  }),
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockRouterPush, replace: jest.fn() }),
  usePathname: () => '/cloud',
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/components/cloud-agent/store/session-form-atoms', () => ({
  selectedProfileIdAtom: jest.requireActual<typeof JotaiModule>('jotai').atom(null),
  resetSessionFormAtom: jest.requireActual<typeof JotaiModule>('jotai').atom(null),
}));

jest.mock('./local-sessions/LocalSessionsProvider', () => ({
  useLocalSessions: () => ({
    localSessions: [],
    restored: true,
    createLocalSession: (draft: unknown) => mockCreateLocalSession(draft),
    retryLocalSession: () => null,
    discardLocalSession: () => {},
    discardedPrompt: 'Fix the upload handoff',
    clearDiscardedPrompt: () => {},
    settleLocalSessions: () => {},
  }),
}));

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMetadata: () => ({ data: [] }),
  useCombinedProfileMetadata: () => ({ data: undefined }),
  useProfiles: () => ({
    data: mockPersonalProfiles,
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
  useCombinedProfiles: () => ({
    data: mockCombinedProfiles,
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
  useProfileAgents: (
    profileId: string,
    options: { organizationId?: string; enabled?: boolean } = {}
  ) => {
    mockProfileCollectionRequests.push({
      hook: 'agents',
      profileId,
      organizationId: options.organizationId,
      enabled: options.enabled,
    });
    if (!profileId || options.enabled === false) return { data: undefined };
    const details = mockProfileDetailsById.get(profileId) as { agents?: unknown[] } | undefined;
    return { data: details?.agents };
  },
  useProfileKiloCommands: (
    profileId: string,
    options: { organizationId?: string; enabled?: boolean } = {}
  ) => {
    mockProfileCollectionRequests.push({
      hook: 'kiloCommands',
      profileId,
      organizationId: options.organizationId,
      enabled: options.enabled,
    });
    if (!profileId || options.enabled === false) return { data: undefined };
    const details = mockProfileDetailsById.get(profileId) as
      | { kiloCommands?: unknown[] }
      | undefined;
    return { data: details?.kiloCommands };
  },
  useRepoBindings: () => ({ data: mockRepoBindings }),
}));

jest.mock('@/hooks/useRefreshRepositories', () => ({
  useRefreshRepositories: () => ({ refresh: jest.fn(), isRefreshing: false }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationDefaults: () => ({ data: undefined }),
}));

const mockDefaultModelCatalog = {
  data: [
    {
      id: 'model-1',
      name: 'Model One',
      isFree: true,
      mayTrainOnYourPrompts: false,
      hasUserByokAvailable: false,
      opencode: { variants: {} },
    },
    {
      id: 'model-2',
      name: 'Model Two',
      isFree: false,
      mayTrainOnYourPrompts: false,
      hasUserByokAvailable: false,
      opencode: { variants: {} },
    },
    {
      id: 'model-3',
      name: 'Model Three',
      isFree: true,
      mayTrainOnYourPrompts: false,
      hasUserByokAvailable: false,
      opencode: { variants: {} },
    },
  ],
};
let mockModelCatalog: { data: unknown[] } | undefined = mockDefaultModelCatalog;
let mockModelCatalogError: Error | null = null;

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => ({
    data: mockModelCatalog,
    isLoading: false,
    error: mockModelCatalogError,
  }),
}));

jest.mock('@/lib/hooks/use-model-preferences', () => ({
  useModelPreferences: () => mockModelPreferences,
}));

jest.mock('@/lib/localStorage', () => ({
  safeLocalStorage: {
    getItem: (key: string) => mockStorage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      mockStorage.set(key, value);
    },
    removeItem: (key: string) => {
      mockStorage.delete(key);
    },
  },
}));

jest.mock(
  '@cloud-agent-shared',
  () => ({
    commandsOrDefault: () => mockDefaultCommands,
  }),
  { virtual: true }
);

jest.mock('@kilocode/cloud-agent-sdk/message-id', () => ({
  generateMessageId: () => 'message-1',
}));

jest.mock('@/components/SetPageTitle', () => ({ SetPageTitle: () => null }));
jest.mock('./CloudAgentModeCombobox', () => ({
  CloudAgentModeCombobox: ({
    onValueChange,
    customOptions,
  }: {
    onValueChange: (value: string) => void;
    customOptions?: { value: string; label: string }[];
  }) =>
    createElement(
      'div',
      null,
      (customOptions ?? []).map(option =>
        createElement(
          'button',
          { key: option.value, onClick: () => onValueChange(option.value) },
          option.label
        )
      )
    ),
}));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({ value }: { value?: string }) => {
    mockModelComboboxValue = value;
    return null;
  },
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
  RepositoryEnvironmentChip: ({
    onChooseEnvironment,
  }: {
    onChooseEnvironment: (environmentId: string) => void;
  }) =>
    createElement(
      'button',
      { onClick: () => onChooseEnvironment('environment-1') },
      'Choose test environment'
    ),
}));
jest.mock('./RepositoryProviderOnboardingPanel', () => ({
  RepositoryProviderOnboardingPanel: () => null,
}));
jest.mock('@radix-ui/react-popover', () => ({ Arrow: () => null }));
jest.mock('@/components/ui/popover', () => {
  const OpenContext = React.createContext(false);
  const OpenChangeContext = React.createContext<((open: boolean) => void) | undefined>(undefined);
  return {
    Popover: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children: React.ReactNode;
    }) =>
      createElement(
        OpenChangeContext.Provider,
        { value: onOpenChange },
        createElement(OpenContext.Provider, { value: open }, children)
      ),
    PopoverAnchor: ({ children }: { children: React.ReactNode }) => children,
    PopoverTrigger: ({ children }: { children: React.ReactElement<{ onClick?: () => void }> }) => {
      const open = React.useContext(OpenContext);
      const onOpenChange = React.useContext(OpenChangeContext);
      return React.cloneElement(children, {
        onClick: () => {
          children.props.onClick?.();
          onOpenChange?.(!open);
        },
      });
    },
    PopoverContent: ({
      id,
      role,
      children,
    }: {
      id?: string;
      role?: string;
      children: React.ReactNode;
    }) => (React.useContext(OpenContext) ? createElement('div', { id, role }, children) : null),
  };
});

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis & {
    Event: typeof Event;
    HTMLElement: typeof HTMLElement;
  };
};

function installMockWindowStorage() {
  const storage = {
    getItem: (key: string) => mockStorage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      mockStorage.set(key, value);
    },
    removeItem: (key: string) => {
      mockStorage.delete(key);
    },
    clear: () => mockStorage.clear(),
    key: (index: number) => Array.from(mockStorage.keys())[index] ?? null,
    get length() {
      return mockStorage.size;
    },
  };
  Object.defineProperty(globalThis.window, 'localStorage', {
    configurable: true,
    value: storage,
  });
}

function installLinkedomDom(): { cleanup: () => void; container: HTMLElement } {
  const requireFromHere = createRequire(__filename);
  const loadLinkedom = (): { parseHTML: LinkedomParseHtml } => {
    try {
      return requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
    } catch {
      return requireFromHere(
        '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
      ) as { parseHTML: LinkedomParseHtml };
    }
  };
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

  // Linkedom has no layout, so the slash-command autocomplete's scrollIntoView
  // call would otherwise throw inside its effect.
  if (!('scrollIntoView' in window.HTMLElement.prototype)) {
    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: () => {},
    });
  }

  if (!('activeElement' in document)) {
    Object.defineProperty(document, 'activeElement', {
      configurable: true,
      get: () => window.document.body,
    });
  }

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');

  return {
    container: container as unknown as HTMLElement,
    cleanup: () => {
      Object.assign(globalThis, previous);
    },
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

function changeFileInput(container: HTMLElement, files: File[]) {
  let onChange: ((event: { target: { files: File[]; value: string } }) => void) | undefined;
  walkFiber(rootFiber(container), fiber => {
    if (
      fiber.type === 'input' &&
      fiber.memoizedProps?.type === 'file' &&
      typeof fiber.memoizedProps.onChange === 'function'
    ) {
      onChange = fiber.memoizedProps.onChange as typeof onChange;
    }
  });
  if (!onChange) throw new Error('file input onChange not found on fiber tree');
  onChange({ target: { files, value: '' } });
}

function collectRepositoryFullNames(node: unknown, names: string[]) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) collectRepositoryFullNames(child, names);
    return;
  }
  const element = node as { props?: Record<string, unknown> };
  const repo = element.props?.repo as { fullName?: string } | undefined;
  if (repo?.fullName) names.push(repo.fullName);
  collectRepositoryFullNames(element.props?.children, names);
}

function changeTextareaValue(container: HTMLElement, value: string) {
  let onChange: ((event: { target: { value: string } }) => void) | undefined;
  walkFiber(rootFiber(container), fiber => {
    if (fiber.type === 'textarea' && typeof fiber.memoizedProps?.onChange === 'function') {
      onChange = fiber.memoizedProps.onChange as typeof onChange;
    }
  });
  if (!onChange) throw new Error('textarea onChange not found on fiber tree');
  onChange({ target: { value } });
}

function pressRepositoryPickerKey(
  container: HTMLElement,
  key: string,
  overrides: {
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
    target?: unknown;
    stopPropagation?: jest.Mock;
  } = {}
) {
  let handler: ((event: Record<string, unknown>) => void) | undefined;
  walkFiber(rootFiber(container), fiber => {
    if (typeof fiber.memoizedProps?.onKeyDownCapture === 'function') {
      handler = fiber.memoizedProps.onKeyDownCapture as typeof handler;
    }
  });
  if (!handler) throw new Error('repository picker key handler not found on fiber tree');
  act(() => {
    handler?.({
      key,
      preventDefault: () => {},
      stopPropagation: overrides.stopPropagation ?? (() => {}),
      target: overrides.target ?? { tagName: 'INPUT' },
      nativeEvent: { isComposing: false, keyCode: 13, ...overrides.nativeEvent },
    });
  });
}

async function waitForStartButton(container: HTMLElement): Promise<HTMLButtonElement> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Start session"]');
    if (button && !button.hasAttribute('disabled')) return button;
  }
  throw new Error('Start session button did not become enabled');
}

class MockXMLHttpRequest {
  readonly upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  status = 200;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  open() {}
  setRequestHeader() {}
  send() {
    queueMicrotask(() => this.onload?.());
  }
  abort() {
    this.onabort?.();
  }
}

type HandoffDraft = {
  request: {
    kind: string;
    input: {
      organizationId?: string;
      attachments?: { path: string; files: string[] };
    };
  };
  firstMessage: { attachmentNames: string[] };
};

let NewSessionPanel: typeof NewSessionPanelComponent;

describe('NewSessionPanel slash-command combobox', () => {
  it('exposes combobox state and links to the active option', async () => {
    jest.clearAllMocks();
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    mockDefaultCommands = [{ name: 'help', description: 'Show help' }];
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel, {})));
      await waitForStartButton(dom.container);
      act(() => changeTextareaValue(dom.container, '/'));

      const textarea = dom.container.querySelector('textarea');
      if (!textarea) throw new Error('textarea missing');
      expect(textarea.getAttribute('role')).toBe('combobox');
      expect(textarea.getAttribute('aria-expanded')).toBe('true');
      expect(textarea.getAttribute('aria-autocomplete')).toBe('list');

      const listboxId = textarea.getAttribute('aria-controls');
      expect(listboxId).toBeTruthy();
      const activeId = textarea.getAttribute('aria-activedescendant');
      expect(activeId).toBe(`${listboxId}-option-0`);

      const document = dom.container.ownerDocument;
      const listbox = document.getElementById(listboxId!);
      expect(listbox?.getAttribute('role')).toBe('listbox');
      const activeOption = document.getElementById(activeId!);
      expect(activeOption?.getAttribute('role')).toBe('option');
      expect(activeOption?.getAttribute('aria-selected')).toBe('true');
      expect(activeOption?.textContent).toContain('/help');

      act(() => changeTextareaValue(dom.container, ''));
      expect(textarea.getAttribute('aria-expanded')).toBe('false');
      expect(textarea.hasAttribute('aria-controls')).toBe(false);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
      mockDefaultCommands = [];
    }
  });
});

beforeAll(async () => {
  ({ NewSessionPanel } = await import('./NewSessionPanel'));
});

const scenarios = [
  {
    label: 'personal',
    organizationId: undefined,
    requestKind: 'new-session',
    basePath: '/cloud',
  },
  {
    label: 'organization',
    organizationId: 'org-123',
    requestKind: 'new-organization-session',
    basePath: '/organizations/org-123/cloud',
  },
] as const;

describe.each(scenarios)('$label NewSessionPanel attachment handoff', scenario => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockUploadUrlRequest = undefined;
    Object.assign(globalThis, { XMLHttpRequest: MockXMLHttpRequest });
  });

  it.each([true, false])(
    'hands off attachments when environment list failure is %s',
    async environmentListFailed => {
      mockEnvironmentListFailed = environmentListFailed;
      const dom = installLinkedomDom();
      const root = createRoot(dom.container);
      let mounted = true;

      try {
        act(() => {
          root.render(
            createElement(
              NewSessionPanel,
              scenario.organizationId ? { organizationId: scenario.organizationId } : {}
            )
          );
        });
        await waitForStartButton(dom.container);

        const repositoryScope = scenario.organizationId
          ? 'organizations.cloudAgentNext'
          : 'cloudAgentNext';
        for (const provider of ['GitHub', 'GitLab']) {
          expect(mockQueryOptions).toHaveBeenCalledWith(
            expect.objectContaining({
              __testKind: `${repositoryScope}.list${provider}Repositories`,
              staleTime: 15 * 60_000,
              gcTime: 15 * 60_000,
              input: {
                forceRefresh: false,
                ...(scenario.organizationId ? { organizationId: scenario.organizationId } : {}),
              },
            })
          );
        }
        for (const procedure of [
          'cloudAgentNext.listBitbucketRepositories',
          'bitbucket.getStatus',
        ]) {
          expect(mockQueryOptions).toHaveBeenCalledWith(
            expect.objectContaining({
              __testKind: `organizations.${procedure}`,
              staleTime: 15 * 60_000,
              gcTime: 15 * 60_000,
              enabled: Boolean(scenario.organizationId),
            })
          );
        }

        act(() => {
          changeFileInput(dom.container, [
            new File(['handoff'], 'handoff.txt', { type: 'text/plain' }),
          ]);
        });

        const startButton = await waitForStartButton(dom.container);
        expect(mockUploadUrlRequest).toBeDefined();

        act(() => startButton.click());

        expect(mockCreateLocalSession).toHaveBeenCalledTimes(1);
        const draft = mockCreateLocalSession.mock.calls[0]?.[0] as unknown as HandoffDraft;
        expect(draft.request.kind).toBe(scenario.requestKind);
        expect(draft.request.input.attachments).toEqual({
          path: mockUploadUrlRequest?.messageUuid,
          files: ['handoff.txt'],
        });
        expect(draft.firstMessage.attachmentNames).toEqual(['handoff.txt']);
        expect(draft.request.input.organizationId).toBe(scenario.organizationId);
        if (environmentListFailed) {
          expect(draft.request.input).not.toHaveProperty('requireEnvironmentChoice');
        } else {
          expect(draft.request.input).toHaveProperty('requireEnvironmentChoice', true);
        }
        expect(mockRouterPush).toHaveBeenCalledWith(
          `${scenario.basePath}/chat?sessionId=local-session-1`
        );

        expect(mockReleaseMutate).not.toHaveBeenCalled();

        act(() => root.unmount());
        mounted = false;
        expect(mockReleaseMutate).not.toHaveBeenCalled();
      } finally {
        if (mounted) act(() => root.unmount());
        dom.cleanup();
        delete (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest }).XMLHttpRequest;
      }
    }
  );
});

describe.each(scenarios)('$label NewSessionPanel context layout', scenario => {
  it('keeps responsive context controls', async () => {
    jest.clearAllMocks();
    mockBillingMode = undefined;
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() =>
        root.render(createElement(NewSessionPanel, { organizationId: scenario.organizationId }))
      );
      await waitForStartButton(dom.container);

      const environmentButton = Array.from(dom.container.querySelectorAll('button')).find(
        button => button.textContent === 'Choose test environment'
      );
      const setupGroup = environmentButton?.parentElement;
      const contextRow = setupGroup?.parentElement;
      const context = contextRow?.parentElement;
      expect(setupGroup?.classList.contains('min-w-min')).toBe(true);
      expect(setupGroup?.className).toContain('@xl/context:ml-auto');
      expect(context?.className).toContain('@container/context');
      expect(contextRow?.className).toContain('flex-col items-start');
      expect(contextRow?.className).toContain('@xl/context:flex-row');
      expect(contextRow?.className).not.toContain('flex-wrap');
      expect(context?.children).toHaveLength(1);
      expect(context?.textContent).not.toContain('Compute');
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});

describe('NewSessionPanel stacked workspace preflight', () => {
  it('blocks button and keyboard submission after a denied refresh and keeps the target removable', async () => {
    jest.clearAllMocks();
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const target = {
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      branch: 'feat/parent',
      repository: mockRepository.fullName,
      prNumber: null,
      organizationId: 'org-123',
    };
    const source: StackedWorkspaceSource = {
      worktreeId: target.worktreeId,
      repository: target.repository,
      gitUrl: `https://github.com/${target.repository}`,
      platform: 'github',
      branch: target.branch,
      prNumber: target.prNumber,
      basePushed: true,
      githubIntegrationId: mockRepository.platformIntegrationId,
      providerInput: { githubRepo: target.repository },
    };
    const message =
      'The GitHub organization IP allow list blocks Kilo from reading this branch. Ask a GitHub organization administrator to review the allow list.';
    const denial = TRPCClientError.from({
      error: {
        code: -32003,
        message,
        data: { code: 'FORBIDDEN', httpStatus: 403, upstreamCode: 'github_ip_allow_list' },
      },
    });
    const lookup = jest.fn<() => Promise<StackedWorkspaceSource>>().mockResolvedValueOnce(source);
    mockGetStackedWorkspaceSource = lookup;

    const store = createStore();
    store.set(stackedWorkspaceTargetAtom, target);
    const queryClient = new QueryClient();
    const queryKey = ['stacked-workspace-source', target.organizationId, target.worktreeId];
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => {
        root.render(
          createElement(
            Provider,
            { store },
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(NewSessionPanel, { organizationId: target.organizationId })
            )
          )
        );
      });
      await waitForStartButton(dom.container);
      expect(queryClient.getQueryState(queryKey)).toMatchObject({
        status: 'success',
        data: source,
      });

      lookup.mockRejectedValueOnce(denial);
      await act(async () => {
        await queryClient.refetchQueries({ queryKey });
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      expect(queryClient.getQueryState(queryKey)).toMatchObject({
        status: 'error',
        data: source,
        error: denial,
      });
      expect(
        Array.from(dom.container.querySelectorAll('[role="status"]'), node => node.textContent)
      ).toContain(message);
      const startButton = dom.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Start session"]'
      );
      const textarea = dom.container.querySelector('textarea');
      if (!startButton || !textarea) throw new Error('Session submission controls missing');
      expect(startButton.hasAttribute('disabled')).toBe(true);

      act(() => startButton.click());
      expect(mockCreateLocalSession).not.toHaveBeenCalled();
      expect(store.get(stackedWorkspaceTargetAtom)).toEqual(target);

      const shortcut = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
        key: 'Enter',
        ctrlKey: true,
      });
      // React uses its legacy input-event path when the test DOM is installed after import.
      Object.assign(textarea, { attachEvent: jest.fn(), detachEvent: jest.fn() });
      act(() => {
        textarea.dispatchEvent(new Event('focusin', { bubbles: true }));
        try {
          textarea.dispatchEvent(shortcut);
        } finally {
          textarea.dispatchEvent(new Event('focusout', { bubbles: true }));
        }
      });
      expect(shortcut.defaultPrevented).toBe(true);
      expect(mockCreateLocalSession).not.toHaveBeenCalled();
      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(store.get(stackedWorkspaceTargetAtom)).toEqual(target);

      const removeButton = dom.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove stacked workspace"]'
      );
      if (!removeButton) throw new Error('Stack target removal control missing');
      act(() => removeButton.click());
      expect(store.get(stackedWorkspaceTargetAtom)).toBeNull();
      expect(dom.container.textContent).not.toContain(message);
      await waitForStartButton(dom.container);
    } finally {
      act(() => root.unmount());
      queryClient.clear();
      dom.cleanup();
      mockGetStackedWorkspaceSource = undefined;
    }
  });

  it('keeps the parent repository through submission and after removing the stack', async () => {
    jest.clearAllMocks();
    mockStorage.clear();
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const parentRepository = {
      fullName: 'parent-owner/parent-repo',
      integrationId: 'integration-parent',
    };
    const target = {
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      branch: 'feat/parent',
      repository: parentRepository.fullName,
      prNumber: null,
      organizationId: 'org-123',
    };
    const source: StackedWorkspaceSource = {
      worktreeId: target.worktreeId,
      repository: parentRepository.fullName,
      gitUrl: `https://github.com/${parentRepository.fullName}`,
      platform: 'github',
      branch: target.branch,
      prNumber: target.prNumber,
      basePushed: true,
      githubIntegrationId: parentRepository.integrationId,
      providerInput: { githubRepo: parentRepository.fullName },
    };
    mockGetStackedWorkspaceSource = jest
      .fn<() => Promise<StackedWorkspaceSource>>()
      .mockResolvedValue(source);

    const store = createStore();
    store.set(stackedWorkspaceTargetAtom, target);
    const queryClient = new QueryClient();
    const queryKey = ['stacked-workspace-source', target.organizationId, target.worktreeId];
    queryClient.setQueryData(queryKey, source);
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => {
        root.render(
          createElement(
            Provider,
            { store },
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(NewSessionPanel, { organizationId: target.organizationId })
            )
          )
        );
      });
      act(() => changeTextareaValue(dom.container, 'Continue the parent work'));
      const startButton = await waitForStartButton(dom.container);
      act(() => startButton.click());

      expect(mockCreateLocalSession).toHaveBeenCalledTimes(1);
      const draft = mockCreateLocalSession.mock.calls[0]?.[0] as {
        repository: string;
        request: {
          input: { githubRepo?: string; githubIntegrationId?: string };
        };
      };
      expect(draft.repository).toBe(parentRepository.fullName);
      expect(draft.request.input.githubRepo).toBe(parentRepository.fullName);
      expect(draft.request.input.githubIntegrationId).toBe(parentRepository.integrationId);

      const removeButton = dom.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove stacked workspace"]'
      );
      if (!removeButton) throw new Error('Stack target removal control missing');
      act(() => removeButton.click());
      expect(store.get(stackedWorkspaceTargetAtom)).toBeNull();
      expect(dom.container.textContent).toContain(parentRepository.fullName);
    } finally {
      act(() => root.unmount());
      queryClient.clear();
      dom.cleanup();
      mockGetStackedWorkspaceSource = undefined;
    }
  });
});

describe('NewSessionPanel compute price', () => {
  async function renderContext(organizationId?: string) {
    jest.clearAllMocks();
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);
    act(() => root.render(createElement(NewSessionPanel, { organizationId })));
    await waitForStartButton(dom.container);
    const context = dom.container.querySelector('[class*="@container/context"]');
    return {
      context,
      cleanup: () => {
        act(() => root.unmount());
        dom.cleanup();
      },
    };
  }

  it.each([
    ['shadow', 'Upcoming compute price: ~$0.18/hr · 2 vCPU / 8 GiB'],
    ['paid', 'Compute price: ~$0.18/hr · 2 vCPU / 8 GiB'],
  ] as const)('shows the personal %s-mode price with the container specs', async (mode, text) => {
    mockBillingMode = mode;
    const { context, cleanup } = await renderContext();
    try {
      expect(context?.lastElementChild?.textContent).toBe(text);
    } finally {
      cleanup();
    }
  });

  it('hides the price when the billing check fails', async () => {
    mockBillingMode = undefined;
    const { context, cleanup } = await renderContext();
    try {
      expect(context?.children).toHaveLength(1);
      expect(context?.textContent).not.toContain('Compute');
    } finally {
      cleanup();
    }
  });

  it('shows the organization price from organization selection', async () => {
    mockBillingMode = 'paid';
    const { context, cleanup } = await renderContext('org-123');
    try {
      expect(context?.textContent).toContain('Compute price');
      expect(mockQueryOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          __testKind: 'organizations.cloudAgentNext.getSandboxSelectionOptions',
        })
      );
    } finally {
      cleanup();
    }
  });
});

describe.each([
  {
    field: 'repository',
    message: 'Select a repository to start the session.',
  },
  {
    field: 'environment',
    message: 'Select an environment to start the session.',
  },
])('NewSessionPanel $field validation', ({ field, message }) => {
  let dom: ReturnType<typeof installLinkedomDom>;
  let root: ReturnType<typeof createRoot>;
  let startButton: HTMLButtonElement;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockEnvironmentListFailed = false;
    mockRepositories = field === 'repository' ? [] : [mockRepository];
    mockEnvironments = ['environment-1', 'environment-2'].map(id => ({
      id,
      name: id,
      repositories: [{ platform: 'github', repoFullName: mockRepository.fullName }],
      createdAt: '2026-11-03T00:00:00.000Z',
      updatedAt: '2026-11-03T00:00:00.000Z',
      plainVarCount: 0,
      secretCount: 0,
      commandCount: 0,
      sandboxAllocation: null,
      configurationRevision: 1,
    }));
    dom = installLinkedomDom();
    root = createRoot(dom.container);
    act(() => root.render(createElement(NewSessionPanel)));
    startButton = await waitForStartButton(dom.container);
    jest.useFakeTimers();
  });

  afterEach(() => {
    act(() => root.unmount());
    jest.useRealTimers();
    dom.cleanup();
  });

  it('announces validation only after submitting and dismisses after five seconds', () => {
    expect(dom.container.querySelector('[role="alert"]')).toBeNull();

    act(() => startButton.click());

    expect(dom.container.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(startButton.getAttribute('aria-describedby')).toBe('new-session-start-validation');
    expect(mockCreateLocalSession).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(4999);
    });
    expect(dom.container.querySelector('[role="alert"]')).not.toBeNull();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(dom.container.querySelector('[role="alert"]')).toBeNull();
    expect(startButton.hasAttribute('aria-describedby')).toBe(false);

    act(() => startButton.click());
    expect(dom.container.querySelector('[role="alert"]')?.textContent).toBe(message);
  });

  it('restarts the dismissal timer on another blocked submission', () => {
    act(() => startButton.click());
    act(() => {
      jest.advanceTimersByTime(4000);
    });
    act(() => startButton.click());
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(dom.container.querySelector('[role="alert"]')?.textContent).toBe(message);
    act(() => {
      jest.advanceTimersByTime(4000);
    });
    expect(dom.container.querySelector('[role="alert"]')).toBeNull();
  });

  if (field === 'environment') {
    it('dismisses immediately when an environment is chosen and permits submission', () => {
      act(() => startButton.click());
      expect(dom.container.querySelector('[role="alert"]')?.textContent).toBe(message);

      const chooseButton = Array.from(dom.container.querySelectorAll('button')).find(
        button => button.textContent === 'Choose test environment'
      );
      if (!chooseButton) throw new Error('Environment choice button missing');
      act(() => chooseButton.click());

      expect(dom.container.querySelector('[role="alert"]')).toBeNull();
      expect(startButton.hasAttribute('aria-describedby')).toBe(false);
      act(() => startButton.click());
      expect(mockCreateLocalSession).toHaveBeenCalledTimes(1);
      expect(mockRouterPush).toHaveBeenCalledTimes(1);
    });
  }
});

describe('NewSessionPanel layered profile preview', () => {
  it('merges the repo-bound base profile with the effective default top layer', async () => {
    jest.clearAllMocks();
    mockEligibility = { isEligible: true, accessLevel: 'full', balance: 0 };
    mockEnvironmentListFailed = false;
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockCombinedProfiles = {
      effectiveDefaultId: 'default-profile',
      allProfiles: [
        { id: 'base-profile', name: 'Base Profile', ownerType: 'organization' },
        { id: 'default-profile', name: 'Default Profile', ownerType: 'organization' },
      ],
    };
    mockRepoBindings = [
      { platform: 'github', repoFullName: mockRepository.fullName, profileId: 'base-profile' },
    ];
    mockProfileDetailsById.set('base-profile', {
      agents: [
        {
          slug: 'base-only',
          name: 'Base Only Agent',
          config: { description: 'base', mode: 'primary' },
        },
        {
          slug: 'shared',
          name: 'Base Shared Agent',
          config: { description: 'base', mode: 'primary' },
        },
      ],
      kiloCommands: [{ name: 'base-command', description: 'base', enabled: true }],
    });
    mockProfileDetailsById.set('default-profile', {
      agents: [
        {
          slug: 'shared',
          name: 'Top Shared Agent',
          config: { description: 'top', mode: 'primary' },
        },
      ],
      kiloCommands: [{ name: 'base-command', description: 'top', enabled: true }],
    });
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => {
        root.render(createElement(NewSessionPanel, { organizationId: 'org-123' }));
      });
      await waitForStartButton(dom.container);

      const labels = Array.from(dom.container.querySelectorAll('button'), button =>
        button.textContent?.trim()
      );
      expect(labels).toContain('Base Only Agent');
      expect(labels).toContain('Top Shared Agent');
      expect(labels).not.toContain('Base Shared Agent');
    } finally {
      act(() => root.unmount());
      dom.cleanup();
      mockCombinedProfiles = undefined;
      mockRepoBindings = [];
      mockProfileDetailsById.clear();
    }
  });

  it('keeps an enabled base command when the top layer disables it', async () => {
    jest.clearAllMocks();
    mockEligibility = { isEligible: true, accessLevel: 'full', balance: 0 };
    mockEnvironmentListFailed = false;
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockCombinedProfiles = {
      effectiveDefaultId: 'default-profile',
      allProfiles: [
        { id: 'base-profile', name: 'Base Profile', ownerType: 'organization' },
        { id: 'default-profile', name: 'Default Profile', ownerType: 'organization' },
      ],
    };
    mockRepoBindings = [
      { platform: 'github', repoFullName: mockRepository.fullName, profileId: 'base-profile' },
    ];
    mockProfileDetailsById.set('base-profile', {
      agents: [],
      kiloCommands: [{ name: 'base-command', description: 'base description', enabled: true }],
    });
    mockProfileDetailsById.set('default-profile', {
      agents: [],
      kiloCommands: [
        { name: 'base-command', description: 'top description', enabled: false },
        { name: 'top-disabled', description: 'disabled top description', enabled: false },
      ],
    });
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => {
        root.render(createElement(NewSessionPanel, { organizationId: 'org-123' }));
      });
      await waitForStartButton(dom.container);
      act(() => changeTextareaValue(dom.container, '/base'));

      expect(dom.container.textContent).toContain('/base-command');
      expect(dom.container.textContent).toContain('base description');
      expect(dom.container.textContent).not.toContain('top description');
      expect(dom.container.textContent).not.toContain('/top-disabled');
    } finally {
      act(() => root.unmount());
      dom.cleanup();
      mockCombinedProfiles = undefined;
      mockRepoBindings = [];
      mockProfileDetailsById.clear();
    }
  });
});

describe('NewSessionPanel submitted model gating', () => {
  const limitedProfileId = 'personal-profile';
  const setLimitedProfileDetails = (details: unknown) => {
    mockPersonalProfiles = [{ id: limitedProfileId, name: 'Personal Profile', isDefault: true }];
    if (details === undefined) {
      mockProfileDetailsById.delete(limitedProfileId);
    } else {
      mockProfileDetailsById.set(limitedProfileId, details);
    }
  };
  const agentCases = [
    {
      label: 'requires more credits for the pinned model',
      model: 'model-2',
      blocked: true,
    },
    {
      // The default seeding picks model-1, the first free entry, so pinning a
      // different free model shows that the agent's model decides the gate.
      label: 'accepts the pinned model within the composer rules',
      model: 'model-3',
      blocked: false,
    },
  ] as const;

  it.each(agentCases)('$label', async ({ model, blocked }) => {
    jest.clearAllMocks();
    mockEligibility = { isEligible: false, accessLevel: 'limited', balance: 0 };
    setLimitedProfileDetails({
      agents: [
        {
          slug: 'pinned-agent',
          name: 'Pinned Agent',
          config: { description: 'test agent', mode: 'primary', model },
        },
      ],
    });
    mockEnvironmentListFailed = false;
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);
    let mounted = true;

    try {
      act(() => {
        root.render(createElement(NewSessionPanel));
      });
      await waitForStartButton(dom.container);

      const agentButton = Array.from(dom.container.querySelectorAll('button')).find(
        button => button.textContent === 'Pinned Agent'
      );
      if (!agentButton) throw new Error('Pinned agent button missing');
      act(() => {
        agentButton.click();
      });

      let gatingButton: HTMLButtonElement | null = null;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
        gatingButton = dom.container.querySelector<HTMLButtonElement>(
          'button[aria-label="Start session"]'
        );
        if (gatingButton && gatingButton.hasAttribute('disabled') === blocked) break;
      }
      if (!gatingButton) throw new Error('Start session button missing after agent selection');
      expect(gatingButton.hasAttribute('disabled')).toBe(blocked);
      if (blocked) {
        expect(dom.container.textContent).toContain('uses a model that needs credits');
      } else {
        expect(dom.container.textContent).not.toContain('uses a model that needs credits');
      }

      act(() => gatingButton.click());
      if (blocked) {
        expect(mockCreateLocalSession).not.toHaveBeenCalled();
        expect(mockRouterPush).not.toHaveBeenCalled();
      } else {
        expect(mockCreateLocalSession).toHaveBeenCalledTimes(1);
        expect(mockRouterPush).toHaveBeenCalledTimes(1);
        expect(mockRouterPush).toHaveBeenCalledWith('/cloud/chat?sessionId=local-session-1');
      }

      act(() => root.unmount());
      mounted = false;
    } finally {
      if (mounted) act(() => root.unmount());
      dom.cleanup();
      mockEligibility = { isEligible: true, accessLevel: 'full', balance: 0 };
    }
  });

  const pinnedAgentProfile = {
    agents: [
      {
        slug: 'pinned-agent',
        name: 'Pinned Agent',
        config: { description: 'test agent', mode: 'primary', model: 'model-3' },
      },
    ],
  };

  function renderLimitedPanel({ withAgent = true }: { withAgent?: boolean } = {}) {
    mockEligibility = { isEligible: false, accessLevel: 'limited', balance: 0 };
    setLimitedProfileDetails(withAgent ? pinnedAgentProfile : undefined);
    mockEnvironmentListFailed = false;
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);
    act(() => {
      root.render(createElement(NewSessionPanel));
    });
    return { dom, root };
  }

  async function settle() {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }

  async function selectPinnedAgent(container: HTMLElement) {
    const agentButton = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent === 'Pinned Agent'
    );
    if (!agentButton) throw new Error('Pinned agent button missing');
    act(() => {
      agentButton.click();
    });
    await settle();
  }

  afterEach(() => {
    mockModelCatalog = mockDefaultModelCatalog;
    mockModelCatalogError = null;
    mockPersonalProfiles = [];
    mockProfileDetailsById.clear();
  });

  it('shows a credit note only once the model catalog has loaded', async () => {
    jest.clearAllMocks();
    mockModelCatalog = undefined;
    const { dom, root } = renderLimitedPanel();

    try {
      await settle();
      expect(dom.container.textContent).not.toContain('needs credits');
      expect(
        dom.container
          .querySelector<HTMLButtonElement>('button[aria-label="Start session"]')
          ?.hasAttribute('disabled')
      ).toBe(true);

      await selectPinnedAgent(dom.container);
      expect(dom.container.textContent).not.toContain('needs credits');
      expect(dom.container.textContent).not.toContain('model list did not load');
      expect(
        dom.container
          .querySelector<HTMLButtonElement>('button[aria-label="Start session"]')
          ?.hasAttribute('disabled')
      ).toBe(true);

      // Once the catalog arrives, the free pin keeps start available with no note.
      mockModelCatalog = mockDefaultModelCatalog;
      act(() => {
        root.render(createElement(NewSessionPanel));
      });
      await waitForStartButton(dom.container);
      expect(dom.container.textContent).not.toContain('needs credits');
      expect(dom.container.textContent).not.toContain('model list did not load');
      expect(
        dom.container
          .querySelector<HTMLButtonElement>('button[aria-label="Start session"]')
          ?.hasAttribute('disabled')
      ).toBe(false);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
      mockEligibility = { isEligible: true, accessLevel: 'full', balance: 0 };
    }
  });

  it('explains that the model list did not load', async () => {
    jest.clearAllMocks();
    mockModelCatalog = undefined;
    mockModelCatalogError = new Error('catalog');
    const { dom, root } = renderLimitedPanel({ withAgent: false });

    try {
      await settle();
      expect(dom.container.textContent).toContain('model list did not load');
      expect(dom.container.textContent).not.toContain('needs credits');
      expect(
        dom.container
          .querySelector<HTMLButtonElement>('button[aria-label="Start session"]')
          ?.hasAttribute('disabled')
      ).toBe(true);

      mockProfileDetailsById.set(limitedProfileId, pinnedAgentProfile);
      act(() => {
        root.render(createElement(NewSessionPanel));
      });
      await selectPinnedAgent(dom.container);
      expect(dom.container.textContent).toContain('model list did not load');
      expect(dom.container.textContent).not.toContain('needs credits');
      expect(
        dom.container
          .querySelector<HTMLButtonElement>('button[aria-label="Start session"]')
          ?.hasAttribute('disabled')
      ).toBe(true);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
      mockEligibility = { isEligible: true, accessLevel: 'full', balance: 0 };
    }
  });
});

describe('NewSessionPanel model preferences', () => {
  const staleModelKey = 'cloud-agent:last-used-model:personal';
  const staleVariantsKey = 'cloud-agent:last-used-variants:personal';

  function reset() {
    jest.clearAllMocks();
    mockEligibility = { isEligible: true, accessLevel: 'full', balance: 0 };
    mockBillingMode = undefined;
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    mockModelCatalog = mockDefaultModelCatalog;
    mockModelCatalogError = null;
    mockModelPreferences = {
      lastSelected: null,
      isLoading: false,
      setLastSelected: jest.fn(),
    };
    mockModelComboboxValue = undefined;
    mockStorage.clear();
  }

  async function settle() {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }

  afterEach(() => {
    mockModelCatalog = mockDefaultModelCatalog;
    mockModelPreferences = {
      lastSelected: null,
      isLoading: false,
      setLastSelected: jest.fn(),
    };
    mockStorage.clear();
  });

  it('ignores stale localStorage model preferences when the server has none', async () => {
    reset();
    mockModelCatalog = {
      data: mockDefaultModelCatalog.data.map(model =>
        model.id === 'model-1'
          ? { ...model, opencode: { variants: { medium: {}, high: {} } } }
          : model
      ),
    };
    mockStorage.set(staleModelKey, 'model-2');
    mockStorage.set(staleVariantsKey, JSON.stringify({ 'model-1': 'high' }));
    const dom = installLinkedomDom();
    installMockWindowStorage();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel)));
      const startButton = await waitForStartButton(dom.container);
      expect(mockModelComboboxValue).toBe('model-1');

      act(() => startButton.click());
      const draft = mockCreateLocalSession.mock.calls[0]?.[0] as {
        request: { input: { model?: string; variant?: string } };
      };
      expect(draft.request.input.model).toBe('model-1');
      expect(draft.request.input.variant).toBe('medium');
      expect(mockModelPreferences.setLastSelected).toHaveBeenCalledWith({
        model: 'model-1',
        variant: 'medium',
      });
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('waits for server model preferences before seeding a fallback model', async () => {
    reset();
    const setLastSelected = jest.fn();
    mockModelPreferences = {
      lastSelected: null,
      isLoading: true,
      setLastSelected,
    };
    const dom = installLinkedomDom();
    installMockWindowStorage();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel)));
      await settle();
      expect(mockModelComboboxValue).toBe('');

      mockModelPreferences = {
        lastSelected: { model: 'model-3' },
        isLoading: false,
        setLastSelected,
      };
      act(() => root.render(createElement(NewSessionPanel)));
      await settle();
      expect(mockModelComboboxValue).toBe('model-3');
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});

describe.each(scenarios)('$label NewSessionPanel repository work', scenario => {
  afterEach(() => {
    jest.restoreAllMocks();
    mockRepositories = [mockRepository];
  });

  it('skips repository reads and partitioning on prompt keystrokes but recomputes on data change', async () => {
    let repositoryReads = 0;
    const trackedRepository = (id: string, fullName: string, accountLogin?: string) => ({
      get id() {
        repositoryReads += 1;
        return id;
      },
      get name() {
        repositoryReads += 1;
        return fullName;
      },
      get fullName() {
        repositoryReads += 1;
        return fullName;
      },
      get private() {
        repositoryReads += 1;
        return false;
      },
      get platformIntegrationId() {
        repositoryReads += 1;
        return 'integration-1';
      },
      get platformAccountLogin() {
        repositoryReads += 1;
        return accountLogin;
      },
    });

    mockRepositories = [
      trackedRepository('repo-1', 'acme/first', 'alice'),
      trackedRepository('repo-2', 'acme/second', 'bob'),
    ];
    mockPartitionRepositories.mockClear();
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() =>
        root.render(createElement(NewSessionPanel, { organizationId: scenario.organizationId }))
      );
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      const initialPartitionCalls = mockPartitionRepositories.mock.calls.length;
      expect(initialPartitionCalls).toBeGreaterThan(0);
      expect(repositoryReads).toBeGreaterThan(0);
      repositoryReads = 0;

      for (const prompt of ['H', 'Hi', 'Hi!']) {
        act(() => changeTextareaValue(dom.container, prompt));
      }

      expect(repositoryReads).toBe(0);
      expect(mockPartitionRepositories).toHaveBeenCalledTimes(initialPartitionCalls);

      mockRepositories = [
        trackedRepository('repo-1', 'acme/first', 'alice'),
        trackedRepository('repo-3', 'acme/refreshed', 'bob'),
      ];
      act(() => changeTextareaValue(dom.container, 'Hi!?'));

      expect(mockPartitionRepositories).toHaveBeenCalledTimes(initialPartitionCalls + 1);
      expect(repositoryReads).toBeGreaterThan(0);

      const pickerRepoNames: string[] = [];
      walkFiber(rootFiber(dom.container), fiber => {
        if (fiber.memoizedProps?.className === 'w-[min(20rem,calc(100vw-2rem))] p-0') {
          collectRepositoryFullNames(fiber.memoizedProps.children, pickerRepoNames);
        }
      });
      expect(pickerRepoNames).toContain('acme/refreshed');
      expect(pickerRepoNames).not.toContain('acme/second');
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});

describe('NewSessionPanel profile collection queries', () => {
  afterEach(() => {
    mockCombinedProfiles = undefined;
    mockPersonalProfiles = [];
    mockRepoBindings = [];
    mockProfileDetailsById.clear();
    mockProfileCollectionRequests.length = 0;
    mockEnvironmentListFailed = true;
  });

  it('loads each resolved layer agents and commands with its owner scope', async () => {
    jest.clearAllMocks();
    mockCombinedProfiles = {
      effectiveDefaultId: 'personal-profile',
      allProfiles: [
        { id: 'org-profile', name: 'Org Profile', ownerType: 'organization' },
        { id: 'personal-profile', name: 'Personal Profile', ownerType: 'user' },
      ],
    };
    mockRepoBindings = [
      { platform: 'github', repoFullName: mockRepository.fullName, profileId: 'org-profile' },
    ];
    mockProfileDetailsById.set('org-profile', {
      agents: [
        {
          slug: 'org-agent',
          name: 'Org Agent',
          config: { description: 'org', mode: 'primary' },
        },
      ],
      kiloCommands: [],
    });
    mockProfileDetailsById.set('personal-profile', {
      agents: [],
      kiloCommands: [{ name: 'personal-command', description: 'personal', enabled: true }],
    });
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => {
        root.render(createElement(NewSessionPanel, { organizationId: 'org-123' }));
      });
      await waitForStartButton(dom.container);

      expect(mockProfileCollectionRequests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            hook: 'agents',
            profileId: 'org-profile',
            organizationId: 'org-123',
            enabled: true,
          }),
          expect.objectContaining({
            hook: 'kiloCommands',
            profileId: 'org-profile',
            organizationId: 'org-123',
            enabled: true,
          }),
          expect.objectContaining({
            hook: 'agents',
            profileId: 'personal-profile',
            organizationId: undefined,
            enabled: true,
          }),
          expect.objectContaining({
            hook: 'kiloCommands',
            profileId: 'personal-profile',
            organizationId: undefined,
            enabled: true,
          }),
        ])
      );
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('loads personal profile collections in personal scope', async () => {
    jest.clearAllMocks();
    mockPersonalProfiles = [{ id: 'personal-profile', name: 'Personal Profile', isDefault: true }];
    mockProfileDetailsById.set('personal-profile', {
      agents: [
        {
          slug: 'personal-agent',
          name: 'Personal Agent',
          config: { description: 'personal', mode: 'primary' },
        },
      ],
      kiloCommands: [],
    });
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel)));
      await waitForStartButton(dom.container);

      expect(mockProfileCollectionRequests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            hook: 'agents',
            profileId: 'personal-profile',
            organizationId: undefined,
            enabled: true,
          }),
          expect.objectContaining({
            hook: 'kiloCommands',
            profileId: 'personal-profile',
            organizationId: undefined,
            enabled: true,
          }),
        ])
      );
      expect(
        Array.from(dom.container.querySelectorAll('button'), button => button.textContent?.trim())
      ).toContain('Personal Agent');
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});

describe('NewSessionPanel prompt repository matching', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = true;
  });

  it('skips ambiguous duplicate URLs and reuses a completed matching URL prefix across edits', async () => {
    jest.clearAllMocks();
    const duplicateA = {
      id: 'dup-1',
      name: 'dup',
      fullName: 'acme/dup',
      private: false,
      platformIntegrationId: 'integration-1',
      platformAccountLogin: 'alice',
    };
    const duplicateB = {
      id: 'dup-2',
      name: 'dup',
      fullName: 'acme/dup',
      private: false,
      platformIntegrationId: 'integration-2',
      platformAccountLogin: 'bob',
    };
    const target = {
      id: 'repo-target',
      name: 'target',
      fullName: 'acme/target',
      private: false,
      platformIntegrationId: 'integration-1',
      platformAccountLogin: 'alice',
    };
    mockRepositories = [duplicateA, duplicateB, target];
    mockEnvironments = [];
    mockEnvironmentListFailed = true;
    const findAllSpy = jest.mocked(
      jest.requireMock<typeof GitUtilsModule>('./utils/git-utils').findAllGitPlatformUrlMatches
    );
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);
    const duplicateUrl = 'https://github.com/acme/dup';
    const targetUrl = 'https://github.com/acme/target';
    const selectedRepoText = () =>
      Array.from(dom.container.querySelectorAll('button'), button => button.textContent ?? '').some(
        text => text.includes('acme/target')
      );

    try {
      act(() => root.render(createElement(NewSessionPanel)));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      findAllSpy.mockClear();

      act(() => changeTextareaValue(dom.container, duplicateUrl));
      expect(selectedRepoText()).toBe(false);
      expect(findAllSpy).toHaveBeenCalledTimes(1);

      act(() => changeTextareaValue(dom.container, `${duplicateUrl} ${targetUrl} `));
      expect(selectedRepoText()).toBe(true);
      findAllSpy.mockClear();

      act(() => changeTextareaValue(dom.container, `${duplicateUrl} ${targetUrl} more context`));
      expect(selectedRepoText()).toBe(true);
      expect(findAllSpy).not.toHaveBeenCalled();

      act(() => changeTextareaValue(dom.container, `prefix ${duplicateUrl} ${targetUrl} more`));
      expect(selectedRepoText()).toBe(true);
      expect(findAllSpy).toHaveBeenCalledTimes(1);
      findAllSpy.mockClear();

      act(() => changeTextareaValue(dom.container, `prefix ${duplicateUrl} ${targetUrl}x more`));
      expect(selectedRepoText()).toBe(true);
      expect(findAllSpy).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});

describe('NewSessionPanel repository picker windowing', () => {
  afterEach(() => {
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = true;
    mockStorage.clear();
  });

  it('mounts a bounded window and keeps keyboard selection across window boundaries', async () => {
    jest.clearAllMocks();
    mockRepositories = Array.from({ length: 120 }, (_, index) => ({
      id: `repo-${index}`,
      name: `repo-${index}`,
      fullName: `acme/repo-${String(index).padStart(3, '0')}`,
      private: false,
      platformIntegrationId: 'integration-1',
    }));
    mockEnvironments = [];
    mockEnvironmentListFailed = true;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel)));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      const trigger = Array.from(dom.container.querySelectorAll('button')).find(
        button => button.textContent?.trim() === 'Repository'
      );
      if (!trigger) throw new Error('repository picker trigger missing');
      act(() => trigger.click());

      const initialOptions = dom.container.querySelectorAll('[role="option"]');
      expect(initialOptions.length).toBeGreaterThan(0);
      expect(initialOptions.length).toBeLessThan(40);

      for (let index = 0; index < 60; index += 1) {
        pressRepositoryPickerKey(dom.container, 'ArrowDown');
      }
      const activeId = dom.container
        .querySelector<HTMLInputElement>('input[placeholder="Search repositories..."]')
        ?.getAttribute('aria-activedescendant');
      expect(activeId).toContain('-option-60');
      const activeOption = activeId ? dom.container.ownerDocument.getElementById(activeId) : null;
      expect(activeOption?.getAttribute('aria-selected')).toBe('true');
      expect(activeOption?.textContent).toContain('acme/repo-060');
      expect(dom.container.querySelectorAll('[role="option"]').length).toBeLessThan(40);

      pressRepositoryPickerKey(dom.container, 'Enter');
      expect(
        Array.from(
          dom.container.querySelectorAll('button'),
          button => button.textContent ?? ''
        ).some(text => text.includes('acme/repo-060'))
      ).toBe(true);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('ignores Enter during IME composition and on interactive targets', async () => {
    jest.clearAllMocks();
    mockRepositories = [
      {
        id: 'repo-1',
        name: 'one',
        fullName: 'acme/one',
        private: false,
        platformIntegrationId: 'integration-1',
      },
      {
        id: 'repo-2',
        name: 'two',
        fullName: 'acme/two',
        private: false,
        platformIntegrationId: 'integration-1',
      },
    ];
    mockEnvironments = [];
    mockEnvironmentListFailed = true;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel)));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      const trigger = Array.from(dom.container.querySelectorAll('button')).find(
        button => button.textContent?.trim() === 'Repository'
      );
      if (!trigger) throw new Error('repository picker trigger missing');
      act(() => trigger.click());

      const searchInput = () =>
        dom.container.querySelector<HTMLInputElement>(
          'input[placeholder="Search repositories..."]'
        );
      expect(searchInput()).not.toBeNull();

      const stopOnIme = jest.fn();
      pressRepositoryPickerKey(dom.container, 'Enter', {
        nativeEvent: { isComposing: true },
        stopPropagation: stopOnIme,
      });
      expect(stopOnIme).not.toHaveBeenCalled();
      expect(searchInput()).not.toBeNull();

      const anchor = dom.container.ownerDocument.createElement('a');
      const nested = dom.container.ownerDocument.createElement('span');
      anchor.appendChild(nested);
      const stopOnAnchor = jest.fn();
      pressRepositoryPickerKey(dom.container, 'Enter', {
        target: nested,
        stopPropagation: stopOnAnchor,
      });
      expect(stopOnAnchor).not.toHaveBeenCalled();
      expect(searchInput()).not.toBeNull();
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});

describe('NewSessionPanel compute price selection gating', () => {
  afterEach(() => {
    mockBillingMode = undefined;
    mockGithubReposLoading = false;
    mockGithubReposPending = false;
    mockGithubReposError = null;
    mockGitlabReposLoading = false;
    mockGitlabReposPending = false;
    mockBitbucketReposLoading = false;
    mockBitbucketReposPending = false;
    mockRecentReposLoading = false;
    mockRecentReposPending = false;
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = true;
  });

  function sandboxSelectionCalls() {
    return mockQueryOptions.mock.calls
      .map(call => call[0] as { __testKind?: string; enabled?: boolean; input?: unknown })
      .filter(
        options =>
          options.__testKind?.endsWith('getSandboxSelectionOptions') && options.enabled !== false
      );
  }

  it('defers the selection query until repository auto-selection commits', async () => {
    jest.clearAllMocks();
    mockBillingMode = 'paid';
    mockGithubReposLoading = true;
    mockGithubReposPending = true;
    mockRepositories = [];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel)));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(sandboxSelectionCalls()).toHaveLength(0);

      mockGithubReposLoading = false;
      mockGithubReposPending = false;
      mockRepositories = [mockRepository];
      act(() => root.render(createElement(NewSessionPanel)));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      const calls = sandboxSelectionCalls();
      expect(calls.length).toBeGreaterThan(0);
      expect(
        calls.some(
          call =>
            call.input !== null &&
            typeof call.input === 'object' &&
            Object.keys(call.input as Record<string, unknown>).length === 0
        )
      ).toBe(false);
      expect(calls.at(-1)?.input).toMatchObject({
        repositoryType: 'github',
        repositoryFullName: mockRepository.fullName,
      });
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('allows the empty-input query when provider loading fails without a selection', async () => {
    jest.clearAllMocks();
    mockBillingMode = 'paid';
    mockGithubReposError = new Error('failed');
    mockRepositories = [];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel)));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      const calls = sandboxSelectionCalls();
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.at(-1)?.input).toEqual({});
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('defers the empty-input query while recent repositories are pending', async () => {
    jest.clearAllMocks();
    mockBillingMode = 'paid';
    mockRecentReposLoading = true;
    mockRecentReposPending = true;
    mockRepositories = [];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel)));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(sandboxSelectionCalls()).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it.each([
    ['GitHub', { github: true }],
    ['GitLab', { gitlab: true }],
    ['recent', { recent: true }],
  ] as const)(
    'defers the empty-input query for %s repositories pending without loading',
    async (_label, pending) => {
      jest.clearAllMocks();
      mockBillingMode = 'paid';
      mockGithubReposPending = Boolean('github' in pending);
      mockGitlabReposPending = Boolean('gitlab' in pending);
      mockRecentReposPending = Boolean('recent' in pending);
      mockRepositories = [];
      mockEnvironments = [];
      mockEnvironmentListFailed = false;
      const dom = installLinkedomDom();
      const root = createRoot(dom.container);

      try {
        act(() => root.render(createElement(NewSessionPanel)));
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
        expect(sandboxSelectionCalls()).toHaveLength(0);
      } finally {
        act(() => root.unmount());
        dom.cleanup();
      }
    }
  );

  it('defers the empty-input query for Bitbucket repositories pending without loading', async () => {
    jest.clearAllMocks();
    mockBillingMode = 'paid';
    mockBitbucketReposPending = true;
    mockRepositories = [];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() =>
        root.render(createElement(NewSessionPanel, { organizationId: 'org-pending-bitbucket' }))
      );
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(sandboxSelectionCalls()).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});

describe('NewSessionPanel repository provider onboarding state', () => {
  it('publishes onboarding state and clears it when connected or unmounted', () => {
    jest.clearAllMocks();
    mockRepositories = [];
    mockGithubIntegrationInstalled = false;
    mockGitlabIntegrationInstalled = false;
    mockEnvironmentListFailed = false;
    const store = createStore();
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);
    let mounted = true;

    try {
      const render = () =>
        root.render(
          createElement(
            Provider,
            { store },
            createElement(NewSessionPanel, { organizationId: 'org-123' })
          )
        );

      act(render);
      expect(store.get(repositoryProviderOnboardingActiveAtom)).toBe(true);

      mockGithubIntegrationInstalled = true;
      act(render);
      expect(store.get(repositoryProviderOnboardingActiveAtom)).toBe(false);

      mockGithubIntegrationInstalled = false;
      act(render);
      expect(store.get(repositoryProviderOnboardingActiveAtom)).toBe(true);

      act(() => root.unmount());
      mounted = false;
      expect(store.get(repositoryProviderOnboardingActiveAtom)).toBe(false);
    } finally {
      if (mounted) act(() => root.unmount());
      dom.cleanup();
      mockRepositories = [mockRepository];
      mockGithubIntegrationInstalled = true;
      mockGitlabIntegrationInstalled = true;
    }
  });
});
