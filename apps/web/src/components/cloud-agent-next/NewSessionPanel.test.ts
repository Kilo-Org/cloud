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
const mockCreateRepositoryLookup = jest.fn();
const mockFindUniqueRepository = jest.fn();
let mockDefaultCommands: { name: string; description?: string }[] = [];

jest.mock('./repository-partitions', () => {
  const actual = jest.requireActual<typeof RepositoryPartitionsModule>('./repository-partitions');
  return {
    ...actual,
    partitionRepositories: (...args: Parameters<typeof actual.partitionRepositories>) => {
      mockPartitionRepositories(...args);
      return actual.partitionRepositories(...args);
    },
    createRepositoryLookup: (...args: Parameters<typeof actual.createRepositoryLookup>) => {
      mockCreateRepositoryLookup(...args);
      return actual.createRepositoryLookup(...args);
    },
    findUniqueRepository: (...args: Parameters<typeof actual.findUniqueRepository>) => {
      mockFindUniqueRepository(...args);
      return actual.findUniqueRepository(...args);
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
const mockCreateLocalSession = jest.fn((_draft: unknown): string | null => 'local-session-1');
let mockDiscardedPrompt: string | null = 'Fix the upload handoff';
const mockClearDiscardedPrompt = jest.fn(() => {
  mockDiscardedPrompt = null;
});
const mockReleaseMutate = jest.fn(async (_input: unknown) => undefined);
let mockModeValue: string | undefined;
let mockModeDisabled: boolean | undefined;
let mockModeOnValueChange: ((value: string) => void) | undefined;
let mockModelComboBoxDisabled: boolean | undefined;
let mockModelOnValueChange: ((model: string) => void) | undefined;
let mockVariantDisabled: boolean | undefined;
let mockVariantOnValueChange: ((variant: string) => void) | undefined;
let mockProfileDisabled: boolean | undefined;
let mockProfileOnSelect: ((id: string | null) => void) | undefined;
let mockEnvironmentDisabled: boolean | undefined;
let mockEnvironmentOnChoose: ((id: string) => void) | undefined;
let mockBrowserViewer: { status: string; kiloUserId?: string } = { status: 'loading' };
let mockUtsStatus: { viewerSession: string | null } | null = null;
let mockEligibility: { isEligible: boolean; accessLevel: 'full' | 'limited'; balance: number } = {
  isEligible: true,
  accessLevel: 'full',
  balance: 0,
};
let mockProfile: unknown;
let mockCombinedProfiles: unknown;
const mockProfileDetailsById = new Map<string, unknown>();
let mockRepoBindings: unknown[] = [];
let mockEnvironmentListFailed = true;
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
      data: {
        repositories: mockRepositories,
        integrationInstalled: mockGithubIntegrationInstalled,
      },
    };
  }
  if (kind.endsWith('listGitLabRepositories')) {
    return {
      ...base,
      data: {
        repositories: emptyMockRepositories,
        integrationInstalled: mockGitlabIntegrationInstalled,
      },
    };
  }
  if (kind.endsWith('listBitbucketRepositories')) {
    return { ...base, data: { status: 'unavailable', repositories: emptyMockRepositories } };
  }
  if (kind.endsWith('bitbucket.getStatus')) {
    return { ...base, data: { status: 'unavailable' } };
  }
  if (kind.endsWith('recentRepositories')) {
    return { ...base, data: { repositories: emptyMockRepositories } };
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
    discardedPrompt: mockDiscardedPrompt,
    clearDiscardedPrompt: mockClearDiscardedPrompt,
    settleLocalSessions: () => {},
  }),
}));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockBrowserViewer,
  useUtsBrowserStatus: () => mockUtsStatus,
}));

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMetadata: () => ({ data: [] }),
  useCombinedProfileMetadata: () => ({ data: undefined }),
  useProfiles: () => ({
    data: [],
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
  useProfileAgents: (profileId: string) => {
    const profile = mockProfileDetailsById.get(profileId) ?? mockProfile;
    return { data: (profile as { agents?: unknown } | undefined)?.agents };
  },
  useProfileKiloCommands: (profileId: string) => {
    const profile = mockProfileDetailsById.get(profileId) ?? mockProfile;
    return { data: (profile as { kiloCommands?: unknown } | undefined)?.kiloCommands };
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
    value,
    onValueChange,
    customOptions,
    disabled,
  }: {
    value?: string;
    onValueChange: (value: string) => void;
    customOptions?: { value: string; label: string }[];
    disabled?: boolean;
  }) => {
    mockModeValue = value;
    mockModeDisabled = disabled;
    mockModeOnValueChange = onValueChange;
    return createElement(
      'div',
      null,
      (customOptions ?? []).map(option =>
        createElement(
          'button',
          { key: option.value, onClick: () => onValueChange(option.value) },
          option.label
        )
      )
    );
  },
}));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({
    value,
    disabled,
    onValueChange,
  }: {
    value?: string;
    disabled?: boolean;
    onValueChange?: (model: string) => void;
  }) => {
    mockModelComboboxValue = value;
    mockModelComboBoxDisabled = disabled;
    mockModelOnValueChange = onValueChange;
    return null;
  },
}));
jest.mock('@/components/shared/VariantCombobox', () => ({
  VariantCombobox: ({
    disabled,
    onValueChange,
  }: {
    disabled?: boolean;
    onValueChange?: (variant: string) => void;
  }) => {
    mockVariantDisabled = disabled;
    mockVariantOnValueChange = onValueChange;
    return null;
  },
}));
jest.mock('@/components/shared/InsufficientBalanceBanner', () => ({
  InsufficientBalanceBanner: () => null,
}));
jest.mock('@/components/cloud-agent/ProfilePickerPopover', () => ({
  ProfilePickerPopover: ({
    disabled,
    onOverrideProfileSelect,
  }: {
    disabled?: boolean;
    onOverrideProfileSelect?: (id: string | null) => void;
  }) => {
    mockProfileDisabled = disabled;
    mockProfileOnSelect = onOverrideProfileSelect;
    return null;
  },
}));
jest.mock('./BrowseCommandsDialog', () => ({ BrowseCommandsDialog: () => null }));
jest.mock('./MobileToolbarPopover', () => ({ MobileToolbarPopover: () => null }));
jest.mock('./MobileSidebarToggle', () => ({ MobileSidebarToggle: () => null }));
jest.mock('./AttachmentPreviewStrip', () => ({
  AttachmentPreviewStrip: ({ attachments }: { attachments: { file: File }[] }) =>
    createElement(
      'div',
      { 'data-attachment-preview': 'true' },
      attachments.map(attachment => attachment.file.name).join(',')
    ),
}));
jest.mock('./RepositoryEnvironmentChip', () => ({
  RepositoryEnvironmentChip: ({
    onChooseEnvironment,
    disabled,
  }: {
    onChooseEnvironment: (environmentId: string) => void;
    disabled?: boolean;
  }) => {
    mockEnvironmentDisabled = disabled;
    mockEnvironmentOnChoose = onChooseEnvironment;
    return createElement(
      'button',
      { disabled, onClick: () => onChooseEnvironment('environment-1') },
      'Choose test environment'
    );
  },
}));
jest.mock('./RepositoryProviderOnboardingPanel', () => ({
  RepositoryProviderOnboardingPanel: () => null,
}));
jest.mock('@radix-ui/react-popover', () => ({ Arrow: () => null }));
jest.mock('@/components/ui/popover', () => {
  const OpenContext = React.createContext(false);
  return {
    Popover: ({ open = false, children }: { open?: boolean; children: React.ReactNode }) =>
      createElement(OpenContext.Provider, { value: open }, children),
    PopoverAnchor: ({ children }: { children: React.ReactNode }) => children,
    PopoverTrigger: ({ children }: { children: React.ReactNode }) => children,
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
  const repositories = element.props?.repositories;
  if (Array.isArray(repositories)) {
    for (const repository of repositories) {
      const fullName = (repository as { fullName?: string } | undefined)?.fullName;
      if (fullName) names.push(fullName);
    }
  }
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
  static instances: MockXMLHttpRequest[] = [];
  static autoComplete = true;
  readonly upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  status = 200;
  aborted = false;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    MockXMLHttpRequest.instances.push(this);
  }
  open() {}
  setRequestHeader() {}
  send() {
    if (MockXMLHttpRequest.autoComplete) queueMicrotask(() => this.onload?.());
  }
  abort() {
    this.aborted = true;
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

beforeEach(() => {
  mockDiscardedPrompt = 'Fix the upload handoff';
});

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
      organizationId: 'org-123',
    };
    const source: StackedWorkspaceSource = {
      worktreeId: target.worktreeId,
      repository: mockRepository.fullName,
      gitUrl: `https://github.com/${mockRepository.fullName}`,
      platform: 'github',
      branch: 'feat/parent',
      prNumber: null,
      basePushed: true,
      githubIntegrationId: mockRepository.platformIntegrationId,
      providerInput: { githubRepo: mockRepository.fullName },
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
      organizationId: 'org-123',
    };
    const source: StackedWorkspaceSource = {
      worktreeId: target.worktreeId,
      repository: parentRepository.fullName,
      gitUrl: `https://github.com/${parentRepository.fullName}`,
      platform: 'github',
      branch: 'feat/parent',
      prNumber: 12,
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
      const badge = dom.container.querySelector('[title*="Base branch feat/parent"]');
      expect(badge?.textContent).toContain('#12');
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

  it('waits for initial repository selection before requesting sandbox options', async () => {
    mockBillingMode = 'paid';
    const { context, cleanup } = await renderContext('org-123');
    try {
      expect(context?.textContent).toContain('Compute price');
      const sandboxOptions = mockQueryOptions.mock.calls
        .map(([options]) => options as Record<string, unknown>)
        .filter(options => String(options.__testKind ?? '').endsWith('getSandboxSelectionOptions'));
      const enabledEmptyRequests = sandboxOptions.filter(
        options =>
          options.enabled !== false &&
          !(options.input as { repositoryFullName?: string } | undefined)?.repositoryFullName
      );
      expect(enabledEmptyRequests).toHaveLength(0);
      expect(sandboxOptions).toContainEqual(
        expect.objectContaining({
          enabled: true,
          input: expect.objectContaining({ repositoryFullName: 'acme/repo' }),
        })
      );
    } finally {
      cleanup();
    }
  });

  it('treats an invalid stacked worktree id as resolved when requesting sandbox options', async () => {
    jest.clearAllMocks();
    mockBillingMode = 'paid';
    mockRepositories = [mockRepository];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const store = createStore();
    store.set(stackedWorkspaceTargetAtom, {
      worktreeId: 'not-a-worktree-id',
      organizationId: 'org-123',
    });
    const queryClient = new QueryClient();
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
              createElement(NewSessionPanel, { organizationId: 'org-123' })
            )
          )
        );
      });
      await waitForStartButton(dom.container);
      const sandboxOptions = mockQueryOptions.mock.calls
        .map(([options]) => options as Record<string, unknown>)
        .filter(options => String(options.__testKind ?? '').endsWith('getSandboxSelectionOptions'));
      expect(sandboxOptions).toContainEqual(
        expect.objectContaining({
          enabled: true,
          input: expect.objectContaining({ repositoryFullName: 'acme/repo' }),
        })
      );
    } finally {
      act(() => root.unmount());
      queryClient.clear();
      dom.cleanup();
    }
  });

  it('requests the default sandbox options once selection resolves without a repository', async () => {
    jest.clearAllMocks();
    mockBillingMode = 'paid';
    mockRepositories = [];
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);
    act(() => root.render(createElement(NewSessionPanel, { organizationId: 'org-123' })));
    try {
      await waitForStartButton(dom.container);
      const sandboxOptions = mockQueryOptions.mock.calls
        .map(([options]) => options as Record<string, unknown>)
        .filter(options => String(options.__testKind ?? '').endsWith('getSandboxSelectionOptions'));
      expect(
        sandboxOptions.some(
          options =>
            options.enabled === true &&
            !(options.input as { repositoryFullName?: string } | undefined)?.repositoryFullName
        )
      ).toBe(true);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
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
    mockProfile = undefined;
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
    mockProfile = undefined;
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

  it('queries only the agents and slash commands collections for each profile layer', async () => {
    jest.clearAllMocks();
    mockEligibility = { isEligible: true, accessLevel: 'full', balance: 0 };
    mockProfile = undefined;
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
    mockProfileDetailsById.set('base-profile', { agents: [], kiloCommands: [] });
    mockProfileDetailsById.set('default-profile', { agents: [], kiloCommands: [] });
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => {
        root.render(createElement(NewSessionPanel, { organizationId: 'org-123' }));
      });
      await waitForStartButton(dom.container);
      const queryKinds = mockQueryOptions.mock.calls.map(([options]) =>
        String((options as { __testKind?: string }).__testKind ?? '')
      );
      expect(queryKinds).not.toContain('agentProfiles.get');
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
    mockProfile = {
      agents: [
        {
          slug: 'pinned-agent',
          name: 'Pinned Agent',
          config: { description: 'test agent', mode: 'primary', model },
        },
      ],
    };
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
      mockProfile = undefined;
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
    mockProfile = withAgent ? pinnedAgentProfile : undefined;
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
      mockProfile = undefined;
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

      mockProfile = pinnedAgentProfile;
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
      mockProfile = undefined;
    }
  });
});

describe('NewSessionPanel model preferences', () => {
  const staleModelKey = 'cloud-agent:last-used-model:personal';
  const staleVariantsKey = 'cloud-agent:last-used-variants:personal';

  function reset() {
    jest.clearAllMocks();
    mockEligibility = { isEligible: true, accessLevel: 'full', balance: 0 };
    mockProfile = undefined;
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

  it('uses the memoized catalog lookup for prompt URLs on each edit', async () => {
    mockRepositories = [
      { ...mockRepository, id: 'repo-1', fullName: 'acme/first' },
      { ...mockRepository, id: 'repo-2', fullName: 'acme/second' },
    ];
    mockCreateRepositoryLookup.mockClear();
    mockFindUniqueRepository.mockClear();
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() =>
        root.render(createElement(NewSessionPanel, { organizationId: scenario.organizationId }))
      );
      await waitForStartButton(dom.container);
      const lookupBuilds = mockCreateRepositoryLookup.mock.calls.length;
      expect(lookupBuilds).toBeGreaterThan(0);

      act(() =>
        changeTextareaValue(dom.container, 'Please inspect https://github.com/acme/second')
      );
      expect(dom.container.textContent).toContain('acme/second');
      expect(mockFindUniqueRepository).toHaveBeenCalled();
      expect(mockCreateRepositoryLookup).toHaveBeenCalledTimes(lookupBuilds);

      act(() =>
        changeTextareaValue(dom.container, 'Please inspect https://github.com/acme/second today')
      );
      act(() => changeTextareaValue(dom.container, 'Now https://github.com/acme/first'));
      expect(dom.container.textContent).toContain('acme/first');
      expect(mockCreateRepositoryLookup).toHaveBeenCalledTimes(lookupBuilds);
      expect(mockFindUniqueRepository.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});

describe('NewSessionPanel draft retirement', () => {
  const peerSignOutNotice = JSON.stringify({
    event: 'session',
    data: { trigger: 'signout' },
  });

  function dispatchStorage(
    key: string | null,
    newValue: string | null,
    storageArea: unknown = null
  ) {
    act(() => {
      const event = new window.Event('storage');
      Object.assign(event, { key, newValue, storageArea });
      window.dispatchEvent(event);
    });
  }

  function textareaValue(container: HTMLElement): unknown {
    let value: unknown;
    walkFiber(rootFiber(container), fiber => {
      if (fiber.type === 'textarea') value = fiber.memoizedProps?.value;
    });
    return value;
  }

  function invokeStartHandler(container: HTMLElement) {
    let onClick: (() => void) | undefined;
    walkFiber(rootFiber(container), fiber => {
      if (
        fiber.type === 'button' &&
        fiber.memoizedProps?.['aria-label'] === 'Start session' &&
        typeof fiber.memoizedProps.onClick === 'function'
      ) {
        onClick = fiber.memoizedProps.onClick as () => void;
      }
    });
    if (!onClick) throw new Error('Start session handler not found');
    act(() => onClick?.());
  }

  function expectComposerRetired(container: HTMLElement) {
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
    const startButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Start session"]'
    );
    const attachButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Attach files"]'
    );
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!textarea || !startButton || !attachButton || !fileInput) {
      throw new Error('Composer controls missing');
    }
    expect(textareaValue(container)).toBe('');
    expect(textarea.hasAttribute('disabled')).toBe(true);
    expect(startButton.hasAttribute('disabled')).toBe(true);
    expect(attachButton.hasAttribute('disabled')).toBe(true);
    expect(fileInput.hasAttribute('disabled')).toBe(true);
    let dragHandlers = 0;
    walkFiber(rootFiber(container), fiber => {
      if (typeof fiber.memoizedProps?.onDragEnter === 'function') dragHandlers += 1;
    });
    expect(dragHandlers).toBe(0);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockBrowserViewer = { status: 'loading' };
    mockUtsStatus = null;
    mockRepositories = [mockRepository];
    mockGithubIntegrationInstalled = true;
    mockGitlabIntegrationInstalled = true;
    mockEnvironments = [];
    mockEnvironmentListFailed = false;
    mockUploadUrlRequest = undefined;
    mockModelCatalog = {
      data: mockDefaultModelCatalog.data.map((model, index) =>
        index === 0 ? { ...model, opencode: { variants: { medium: {}, high: {} } } } : model
      ),
    };
    mockModelPreferences = { lastSelected: null, isLoading: false, setLastSelected: jest.fn() };
    mockModelComboboxValue = undefined;
    mockModeValue = undefined;
    mockModeDisabled = undefined;
    mockModeOnValueChange = undefined;
    mockModelComboBoxDisabled = undefined;
    mockModelOnValueChange = undefined;
    mockVariantDisabled = undefined;
    mockVariantOnValueChange = undefined;
    mockProfileDisabled = undefined;
    mockProfileOnSelect = undefined;
    mockEnvironmentDisabled = undefined;
    mockEnvironmentOnChoose = undefined;
    MockXMLHttpRequest.instances = [];
    MockXMLHttpRequest.autoComplete = true;
  });

  afterEach(() => {
    mockBrowserViewer = { status: 'loading' };
    mockUtsStatus = null;
    mockModelCatalog = mockDefaultModelCatalog;
    MockXMLHttpRequest.autoComplete = true;
    MockXMLHttpRequest.instances = [];
    delete (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest }).XMLHttpRequest;
  });

  it('retires the draft on a peer sign-out notice and blocks submission', async () => {
    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-a' };
    mockUtsStatus = { viewerSession: 'session-a' };
    const dom = installLinkedomDom();
    installMockWindowStorage();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel, { userId: 'user-a' })));
      const startButton = await waitForStartButton(dom.container);
      expect(textareaValue(dom.container)).toBe('Fix the upload handoff');
      const staleModeChange = mockModeOnValueChange;
      const staleModelChange = mockModelOnValueChange;
      const staleVariantChange = mockVariantOnValueChange;
      const staleProfileSelect = mockProfileOnSelect;
      const staleEnvironmentChoose = mockEnvironmentOnChoose;
      expect(mockVariantDisabled).toBe(false);

      dispatchStorage('unrelated-key', 'changed', window.localStorage);
      dispatchStorage(
        'nextauth.message',
        JSON.stringify({ event: 'session', data: { trigger: 'signin' } }),
        window.localStorage
      );
      dispatchStorage('nextauth.message', peerSignOutNotice, {});
      expect(startButton.hasAttribute('disabled')).toBe(false);
      expect(textareaValue(dom.container)).toBe('Fix the upload handoff');

      const clearCallsBefore = mockClearDiscardedPrompt.mock.calls.length;
      dispatchStorage('nextauth.message', peerSignOutNotice, window.localStorage);

      expectComposerRetired(dom.container);
      expect(mockClearDiscardedPrompt.mock.calls.length).toBe(clearCallsBefore + 1);
      expect(mockModeDisabled).toBe(true);
      expect(mockModelComboBoxDisabled).toBe(true);
      expect(mockProfileDisabled).toBe(true);
      expect(mockEnvironmentDisabled).toBe(true);
      expect(mockModeValue).toBe('code');
      expect(mockModelComboboxValue).toBe('');
      act(() => {
        staleModeChange?.('plan');
        staleModelChange?.('model-2');
        staleVariantChange?.('high');
        staleProfileSelect?.('profile-1');
        staleEnvironmentChoose?.('environment-1');
      });
      expect(mockModelPreferences.setLastSelected).not.toHaveBeenCalled();
      expect(mockModeValue).toBe('code');
      expect(mockModelComboboxValue).toBe('');
      act(() => changeTextareaValue(dom.container, 'attempted after retirement'));
      expect(textareaValue(dom.container)).toBe('');
      act(() => startButton.click());
      invokeStartHandler(dom.container);
      expect(mockCreateLocalSession).not.toHaveBeenCalled();
      expect(mockRouterPush).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('retires the draft when the browser viewer changes account', async () => {
    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-a' };
    mockUtsStatus = { viewerSession: 'session-a' };
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel, { userId: 'user-a' })));
      await waitForStartButton(dom.container);
      expect(textareaValue(dom.container)).toBe('Fix the upload handoff');

      mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-b' };
      mockUtsStatus = { viewerSession: 'session-b' };
      act(() => root.render(createElement(NewSessionPanel, { userId: 'user-a' })));

      expectComposerRetired(dom.container);
      const startButton = dom.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Start session"]'
      );
      act(() => startButton?.click());
      invokeStartHandler(dom.container);
      expect(mockCreateLocalSession).not.toHaveBeenCalled();
      expect(mockRouterPush).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('retires the draft when the initial viewer differs from the server-rendered user', async () => {
    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-b' };
    mockUtsStatus = { viewerSession: 'session-b' };
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel, { userId: 'user-a' })));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      expectComposerRetired(dom.container);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('does not navigate when local session creation is refused', async () => {
    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-a' };
    mockUtsStatus = { viewerSession: 'session-a' };
    mockCreateLocalSession.mockReturnValueOnce(null);
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel, { userId: 'user-a' })));
      const startButton = await waitForStartButton(dom.container);
      act(() => startButton.click());

      expect(mockCreateLocalSession).toHaveBeenCalledTimes(1);
      expect(mockRouterPush).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('drops retired attachments without asking the next session to release them', async () => {
    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-a' };
    mockUtsStatus = { viewerSession: 'session-a' };
    MockXMLHttpRequest.autoComplete = false;
    Object.assign(globalThis, { XMLHttpRequest: MockXMLHttpRequest });
    const dom = installLinkedomDom();
    const root = createRoot(dom.container);

    try {
      act(() => root.render(createElement(NewSessionPanel, { userId: 'user-a' })));
      await waitForStartButton(dom.container);
      act(() => {
        changeFileInput(dom.container, [
          new File(['handoff'], 'handoff.txt', { type: 'text/plain' }),
        ]);
      });
      expect(
        dom.container.querySelector('[data-attachment-preview="true"]')?.textContent
      ).toContain('handoff.txt');
      for (let attempt = 0; attempt < 80 && MockXMLHttpRequest.instances.length === 0; attempt++) {
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
      }
      expect(mockUploadUrlRequest).toBeDefined();
      const xhr = MockXMLHttpRequest.instances[0];
      if (!xhr) throw new Error('Upload XHR was not created');
      expect(xhr.onload).not.toBeNull();
      expect(xhr.aborted).toBe(false);

      mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-b' };
      mockUtsStatus = { viewerSession: 'session-b' };
      act(() => root.render(createElement(NewSessionPanel, { userId: 'user-a' })));

      expectComposerRetired(dom.container);
      expect(dom.container.querySelector('[data-attachment-preview="true"]')).toBeNull();
      expect(xhr.aborted).toBe(true);
      expect(mockReleaseMutate).not.toHaveBeenCalled();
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
