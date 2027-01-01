import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { GATE_THRESHOLDS } from '@kilocode/app-shared/code-review';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import React, { act, createElement } from 'react';
import type { Root, createRoot as CreateRoot } from 'react-dom/client';
import type * as AlertModule from '@/components/ui/alert';
import type {
  NormalizedSavedReviewConfig,
  ReviewConfigForm as ReviewConfigFormComponent,
  SavedReviewConfigSource,
  normalizeSavedReviewConfig as NormalizeSavedReviewConfig,
  resolveReviewCoverageState,
} from './ReviewConfigForm';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryRoute = 'config' | 'repos' | 'compute';

type QueryState = {
  data: unknown;
  isLoading: boolean;
  isFetching?: boolean;
  error: Error | null;
};

type MockMutationOptions = {
  mutationFn?: (variables: unknown) => Promise<unknown>;
  onSuccess?: (data: unknown, variables?: unknown) => unknown;
  onError?: (error: Error) => unknown;
};

const mockPatch = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockToggle = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockReconcile = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockRotate = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockRefetch = jest.fn<() => Promise<unknown>>(() => Promise.resolve({ data: undefined }));
const mockSetQueryData = jest.fn();
const mockQueryOptions: Array<{ __query?: QueryRoute; enabled?: boolean }> = [];
const mockToast = { success: jest.fn(), error: jest.fn(), warning: jest.fn() };

const organizationConfig = {
  isEnabled: false,
  reviewStyle: 'balanced',
  focusAreas: [],
  customInstructions: '',
  modelSlug: 'anthropic/claude-sonnet-4',
  thinkingEffort: null,
  gateThreshold: 'off',
  repositorySelectionMode: 'all',
  selectedRepositoryIds: [],
  repositoryModelOverrides: [],
  excludedBaseBranches: [],
  repositoryExcludedBaseBranches: [],
  council: null,
  councilEnabledRepositoryIds: [],
  disableReviewMd: false,
  reviewGuidelineSourceRepositories: [],
  skipBotPullRequests: true,
  autoResolveFixedThreads: false,
  sandboxAllocation: null,
  manuallyAddedRepositories: [],
};

const repositories = {
  integrationInstalled: true,
  repositories: [],
  syncedAt: null,
};

const computeOptions = {
  enabled: true,
  options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g') }],
};

const queryStates: Record<QueryRoute, QueryState> = {
  config: { data: organizationConfig, isLoading: false, error: null },
  repos: { data: repositories, isLoading: false, error: null },
  compute: { data: computeOptions, isLoading: false, error: null },
};

function routeQuery(options: { __query?: QueryRoute } | undefined): QueryState {
  const route = options?.__query;
  if (!route) throw new Error('useQuery received an unrouted options object');
  return queryStates[route];
}

const mutationOptions =
  (mutationFn: (variables: unknown) => Promise<unknown>) => (options?: MockMutationOptions) => ({
    ...options,
    mutationFn,
  });

const configQuery = (route: QueryRoute, tag: string) => ({
  queryOptions: () => ({ queryKey: [tag], __query: route }),
  queryKey: () => [tag],
});

const mockElement = (tag: string, props: Record<string, unknown>, children?: React.ReactNode) =>
  createElement(tag, props as React.HTMLAttributes<HTMLElement>, children);

const mockTrpc = {
  organizations: {
    reviewAgent: {
      getReviewConfig: configQuery('config', 'org.config'),
      getGitLabStatus: { queryKey: () => ['org.gitlabStatus'] },
      listGitHubRepositories: configQuery('repos', 'org.gh.repos'),
      listGitLabRepositories: configQuery('repos', 'org.gl.repos'),
      patchReviewConfig: { mutationOptions: mutationOptions(mockPatch) },
      toggleReviewAgent: { mutationOptions: mutationOptions(mockToggle) },
      reconcileGitLabWebhooks: { mutationOptions: mutationOptions(mockReconcile) },
      rotateGitLabWebhookSecret: { mutationOptions: mutationOptions(mockRotate) },
    },
    cloudAgentNext: {
      getSandboxSelectionOptions: configQuery('compute', 'org.compute'),
    },
  },
  personalReviewAgent: {
    getReviewConfig: configQuery('config', 'personal.config'),
    getGitLabStatus: { queryKey: () => ['personal.gitlabStatus'] },
    listGitHubRepositories: configQuery('repos', 'personal.gh.repos'),
    listGitLabRepositories: configQuery('repos', 'personal.gl.repos'),
    patchReviewConfig: { mutationOptions: mutationOptions(mockPatch) },
    toggleReviewAgent: { mutationOptions: mutationOptions(mockToggle) },
    reconcileGitLabWebhooks: { mutationOptions: mutationOptions(mockReconcile) },
  },
  gitlab: {
    regenerateWebhookSecret: { mutationOptions: mutationOptions(mockRotate) },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __query?: QueryRoute; enabled?: boolean }) => {
    mockQueryOptions.push(options);
    const state = routeQuery(options);
    return {
      data: state.data,
      isLoading: state.isLoading,
      isFetching: state.isFetching ?? false,
      isError: Boolean(state.error),
      error: state.error,
      refetch: mockRefetch,
    };
  },
  useMutation: (options: MockMutationOptions | undefined) => {
    // Mirror TanStack Query, which updates an in-flight mutation's options when
    // the observer re-renders, so success handlers observe the latest closure.
    const optionsRef = React.useRef(options);
    optionsRef.current = options;
    return {
      isPending: false,
      error: null,
      data: undefined,
      mutate: (variables: unknown) => {
        void Promise.resolve()
          .then(() => optionsRef.current?.mutationFn?.(variables))
          .then(
            data => optionsRef.current?.onSuccess?.(data, variables),
            error => optionsRef.current?.onError?.(error as Error)
          );
      },
      mutateAsync: (variables: unknown) =>
        Promise.resolve()
          .then(() => optionsRef.current?.mutationFn?.(variables))
          .then(
            async data => {
              await optionsRef.current?.onSuccess?.(data, variables);
              return data;
            },
            error => {
              optionsRef.current?.onError?.(error as Error);
              throw error;
            }
          ),
    };
  },
  useQueryClient: () => ({
    invalidateQueries: () => Promise.resolve(),
    getQueryData: () => queryStates.config.data,
    setQueryData: (...args: unknown[]) => mockSetQueryData(...args),
    query: () => Promise.resolve(undefined),
  }),
}));

jest.mock('sonner', () => ({ toast: mockToast }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) =>
    createElement('a', { href }, children),
}));
jest.mock('date-fns', () => ({ formatDistanceToNow: () => 'just now' }));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('@/hooks/useRefreshRepositories', () => ({
  useRefreshRepositories: () => ({ refresh: jest.fn(), isRefreshing: false }),
}));

let mockModelOptions = [
  { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', variants: [] as string[] },
];
let mockIsLoadingModels = false;
let mockIsCatalogLoaded = true;

jest.mock('@/components/cloud-agent/hooks/useOrganizationModels', () => ({
  useOrganizationModels: () => ({
    modelOptions: mockModelOptions,
    isLoadingModels: mockIsLoadingModels,
    isCatalogLoaded: mockIsCatalogLoaded,
  }),
}));

jest.mock('./CodeReviewActionRequiredAlert', () => ({ CodeReviewActionRequiredAlert: () => null }));
jest.mock('./CodeReviewComputeNotice', () => ({
  CodeReviewComputeNotice: () => createElement('div', { 'data-testid': 'compute-notice' }),
}));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({ className }: { className?: string }) =>
    createElement('div', { 'data-testid': 'model-combobox', className }),
}));
jest.mock('./ReviewMdConversionDialog', () => ({ ReviewMdConversionDialog: () => null }));
jest.mock('./CouncilSpecialistPicker', () => ({ CouncilSpecialistPicker: () => null }));
jest.mock('./RepositoryOverrideCards', () => ({ RepositoryOverrideSection: () => null }));
jest.mock('./BranchExclusions', () => ({ GlobalSkipBranchesEditor: () => null }));

type MockElementProps = Record<string, unknown> & { children?: React.ReactNode };

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, variant, ...props }: MockElementProps) =>
    mockElement(
      'span',
      { ...props, 'data-slot': 'badge', 'data-variant': variant ?? 'default' },
      children
    ),
}));
jest.mock('@/components/ui/card', () => {
  const Container = ({ children, ...props }: MockElementProps) =>
    mockElement('div', props, children);
  return {
    Card: Container,
    CardHeader: Container,
    CardTitle: Container,
    CardDescription: Container,
    CardContent: Container,
  };
});
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, variant, size: _size, ...props }: MockElementProps) =>
    mockElement(
      'button',
      { type: 'button', ...props, 'data-variant': variant ?? 'default' },
      children
    ),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: MockElementProps) => mockElement('label', props, children),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: Record<string, unknown>) => mockElement('input', props),
}));
jest.mock('@/components/ui/textarea', () => ({
  Textarea: (props: Record<string, unknown>) => mockElement('textarea', props),
}));
jest.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({ checked, onCheckedChange: _onCheckedChange, ...props }: Record<string, unknown>) =>
    mockElement('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      readOnly: true,
      ...props,
    }),
}));
jest.mock('@/components/ui/switch', () => ({
  Switch: ({ checked, onCheckedChange, ...props }: Record<string, unknown>) =>
    mockElement('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': Boolean(checked),
      onClick: () => (onCheckedChange as ((next: boolean) => void) | undefined)?.(!checked),
      ...props,
    }),
}));
jest.mock('@/components/ui/select', () => ({
  Select: ({
    children,
    value: _value,
    onValueChange: _onValueChange,
    disabled,
    ...props
  }: MockElementProps) =>
    mockElement('div', { ...props, 'data-disabled': String(Boolean(disabled)) }, children),
  SelectTrigger: ({ children, ...props }: MockElementProps) =>
    mockElement('div', { ...props, 'data-testid': 'select-trigger' }, children),
  SelectValue: () => null,
  SelectContent: ({ children, ...props }: MockElementProps) => mockElement('div', props, children),
  SelectItem: ({ children, value, ...props }: MockElementProps) =>
    mockElement('div', { ...props, 'data-select-item-value': String(value) }, children),
}));
jest.mock('@/components/ui/alert', () => {
  const actual = jest.requireActual<typeof AlertModule>('@/components/ui/alert');
  return {
    ...actual,
    Alert: ({ children, variant, ...props }: MockElementProps) =>
      mockElement('div', { ...props, 'data-slot': 'alert', 'data-variant': variant }, children),
  };
});

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  // linkedom does not expose input event handler properties, which makes React
  // fall back to its legacy propertychange polyfill for controlled fields.
  Object.defineProperty(document, 'oninput', {
    value: () => undefined,
    configurable: true,
    writable: true,
  });
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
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
  if (!container) throw new Error('ReviewConfigForm test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

async function flush(rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

let ReviewConfigForm: typeof ReviewConfigFormComponent;
let gateThresholdOptions: { value: string; label: string }[];
let resolveCoverageState: typeof resolveReviewCoverageState;
let normalizeSavedConfig: typeof NormalizeSavedReviewConfig;
let createRoot: typeof CreateRoot;

beforeAll(async () => {
  const dom = installDom();
  try {
    // react-dom captures DOM feature support (including input event support) at
    // module load, so install the test DOM before importing it.
    const reactDom = await import('react-dom/client');
    createRoot = reactDom.createRoot;
    const mod = await import('./ReviewConfigForm');
    ReviewConfigForm = mod.ReviewConfigForm;
    gateThresholdOptions = mod.GATE_THRESHOLD_OPTIONS;
    resolveCoverageState = mod.resolveReviewCoverageState;
    normalizeSavedConfig = mod.normalizeSavedReviewConfig;
  } finally {
    dom.cleanup();
  }
});

describe('ReviewConfigForm', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    jest.clearAllMocks();
    mockQueryOptions.length = 0;
    mockModelOptions = [
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', variants: [] as string[] },
    ];
    mockIsLoadingModels = false;
    mockIsCatalogLoaded = true;
    queryStates.config = { data: organizationConfig, isLoading: false, error: null };
    queryStates.repos = { data: repositories, isLoading: false, error: null };
    queryStates.compute = { data: computeOptions, isLoading: false, error: null };
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function unmountForm() {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  }

  async function renderForm(
    props: Partial<React.ComponentProps<typeof ReviewConfigFormComponent>> = {}
  ) {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'gitlab',
          ...props,
        })
      );
    });
    await flush();
  }

  function expectResponsiveCardPadding() {
    const padded = Array.from(container.querySelectorAll<HTMLElement>('div')).filter(
      element => element.classList.contains('p-4') && element.classList.contains('sm:p-6')
    );
    expect(padded.length).toBeGreaterThanOrEqual(2);
  }

  function coverageStatus(): HTMLElement {
    const status = container.querySelector<HTMLElement>('[data-testid="review-coverage-status"]');
    if (!status) throw new Error('Coverage status badge not found');
    return status;
  }

  function repositoriesHelperText(): string {
    const label = Array.from(container.querySelectorAll('label')).find(
      element => element.textContent?.trim() === 'Repositories'
    );
    const helper = label?.parentElement?.querySelector('p');
    return helper?.textContent?.trim() ?? '';
  }

  function buttonByText(text: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      element => element.textContent?.trim() === text
    );
    if (!button) throw new Error(`Button not found: ${text}`);
    return button;
  }

  function setFieldValue(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    let prototype: object | null = Object.getPrototypeOf(field);
    let setter: ((next: string) => void) | undefined;
    while (prototype && !setter) {
      setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      prototype = Object.getPrototypeOf(prototype);
    }
    if (!setter) throw new Error('Field value setter not found');
    const set = setter;
    act(() => {
      set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function hasDisabledFieldsetAncestor(element: Element | null): boolean {
    for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
      if (node.tagName.toLowerCase() === 'fieldset' && node.hasAttribute('disabled')) return true;
    }
    return false;
  }

  it('derives PR Gate Threshold options from the shared enum and renders them in order', async () => {
    expect(gateThresholdOptions.map(option => option.value)).toEqual([...GATE_THRESHOLDS]);
    expect(gateThresholdOptions).toEqual([
      { value: 'off', label: 'Off' },
      { value: 'all', label: 'All findings' },
      { value: 'warning', label: 'Warnings and above' },
      { value: 'critical', label: 'Critical issues only' },
    ]);

    await renderForm({ platform: 'github' });

    const gateLabel = Array.from(container.querySelectorAll('label')).find(
      element => element.textContent?.trim() === 'PR Gate Threshold'
    );
    const items = Array.from(
      gateLabel?.parentElement?.querySelectorAll<HTMLElement>('[data-select-item-value]') ?? []
    );
    expect(
      items.map(item => ({
        value: item.getAttribute('data-select-item-value'),
        label: item.textContent?.trim(),
      }))
    ).toEqual(gateThresholdOptions);
  });

  it('disables mutations and shows a permission notice without billing permission', async () => {
    await renderForm({ canManage: false });

    const saveButton = buttonByText('Save Configuration');
    expect(saveButton.disabled).toBe(true);
    expect(buttonByText('Set up webhooks').disabled).toBe(true);
    const enableSwitch = container.querySelector<HTMLButtonElement>('#enable-agent');
    expect(enableSwitch?.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('#auto-configure-webhooks')?.disabled).toBe(
      true
    );
    expect(container.textContent).toMatch(
      /Only organization owners, admins, and billing managers can change Code Reviewer\s+settings\./
    );
    const radioButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
    );
    expect(radioButtons.length).toBeGreaterThan(0);
    expect(radioButtons.every(radio => radio.disabled)).toBe(true);
    const computeSection = container.querySelector(
      'section[aria-labelledby="review-compute-heading"]'
    );
    expect(computeSection).not.toBeNull();
    expect(computeSection?.querySelector('[data-disabled="true"]')).not.toBeNull();

    await act(async () => {
      saveButton.dispatchEvent(new Event('click', { bubbles: true }));
      buttonByText('Set up webhooks').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockPatch).not.toHaveBeenCalled();
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockReconcile).not.toHaveBeenCalled();

    // Read-only webhook details stay available to members without billing permission.
    const manualSetupButton = buttonByText('Show manual webhook setup instructions');
    expect(manualSetupButton.disabled).toBe(false);
    expect(hasDisabledFieldsetAncestor(manualSetupButton)).toBe(false);
    await act(async () => {
      manualSetupButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    const webhookUrlCode = Array.from(container.querySelectorAll('code')).find(element =>
      element.textContent?.includes('/api/webhooks/gitlab')
    );
    const copyWebhookUrlButton = webhookUrlCode?.parentElement?.querySelector('button');
    expect(copyWebhookUrlButton).not.toBeNull();
    expect(copyWebhookUrlButton?.disabled).toBe(false);
    expect(hasDisabledFieldsetAncestor(copyWebhookUrlButton ?? null)).toBe(false);

    const regenerateSecretButton = buttonByText('Regenerate Secret');
    expect(regenerateSecretButton.disabled).toBe(true);
    await act(async () => {
      regenerateSecretButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();
    expect(mockRotate).not.toHaveBeenCalled();
  });

  it('disables repository selection controls without billing permission', async () => {
    queryStates.config = {
      data: { ...organizationConfig, repositorySelectionMode: 'selected' },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ canManage: false, platform: 'github' });

    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="Search repositories..."]')
        ?.disabled
    ).toBe(true);
    expect(buttonByText('Select All').disabled).toBe(true);
    expect(buttonByText('Deselect All').disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('#repo-1')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('#use-review-md')?.disabled).toBe(true);
  });

  it('renders an inline destructive alert when saving fails', async () => {
    mockPatch.mockRejectedValueOnce(new Error('You do not have permission to manage billing'));

    await renderForm({ platform: 'github' });

    const saveButton = buttonByText('Save Configuration');
    expect(saveButton.disabled).toBe(false);

    await act(async () => {
      saveButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockPatch).toHaveBeenCalledTimes(1);
    const alert = container.querySelector('[data-variant="destructive"]');
    expect(alert?.textContent).toContain('You do not have permission to manage billing');
  });

  it('shows a loading state while configuration loads', async () => {
    queryStates.config = { data: undefined, isLoading: true, error: null };

    await renderForm();

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain('Loading review configuration');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expectResponsiveCardPadding();
  });

  it('updates from the loading state to the hydrated form without hook-order errors', async () => {
    queryStates.config = { data: undefined, isLoading: true, error: null };
    await renderForm({ platform: 'github', integrationConnected: true });
    expect(container.textContent).toContain('Loading review configuration');

    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(container.textContent).not.toContain('Loading review configuration');
    expect(container.querySelector('#enable-agent')).not.toBeNull();
    expect(container.textContent).toContain('1 of 1 repositories selected');
  });

  it('renders a retryable error state when configuration fails to load', async () => {
    queryStates.config = {
      data: undefined,
      isLoading: false,
      error: Object.assign(new Error('Request timed out'), { data: { code: 'TIMEOUT' } }),
    };

    await renderForm();

    expect(container.textContent).toContain('Could not load Code Reviewer configuration');
    const retry = buttonByText('Try again');
    expect(retry.className).toContain('min-h-11');
    expect(retry.className).toContain('sm:min-h-9');
    expectResponsiveCardPadding();

    await act(async () => {
      retry.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('renders access guidance without retry when configuration is forbidden', async () => {
    queryStates.config = {
      data: undefined,
      isLoading: false,
      error: Object.assign(new Error('Forbidden'), { data: { code: 'FORBIDDEN' } }),
    };

    await renderForm();

    expect(container.textContent).toContain('Could not load Code Reviewer configuration');
    expect(container.textContent).toContain('You do not have access to these settings');
    expectResponsiveCardPadding();
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent?.trim() === 'Try again'
      )
    ).toBe(false);
  });

  it('renders one flat settings surface with aligned reading width and stacked switch rows', async () => {
    queryStates.config = {
      data: { ...organizationConfig, repositorySelectionMode: 'selected' },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });
    expectResponsiveCardPadding();

    const cardDescription = Array.from(container.querySelectorAll<HTMLElement>('div')).find(
      element =>
        element.textContent?.includes('Customize how Code Reviewer analyzes') &&
        element.classList.contains('max-w-3xl')
    );
    expect(cardDescription).toBeDefined();

    const scopeSection = container.querySelector<HTMLElement>(
      'section[aria-labelledby="review-scope-heading"]'
    );
    expect(scopeSection).not.toBeNull();
    expect(scopeSection?.classList.contains('border')).toBe(false);
    expect(scopeSection?.classList.contains('rounded-lg')).toBe(false);
    expect(scopeSection?.classList.contains('border-t')).toBe(true);
    expect(scopeSection?.classList.contains('border-border')).toBe(true);
    expect(scopeSection?.classList.contains('pt-6')).toBe(true);

    const computeSection = container.querySelector<HTMLElement>(
      'section[aria-labelledby="review-compute-heading"]'
    );
    expect(computeSection).not.toBeNull();
    expect(computeSection?.classList.contains('border')).toBe(false);
    expect(computeSection?.classList.contains('rounded-lg')).toBe(false);
    expect(computeSection?.classList.contains('border-t')).toBe(true);
    expect(computeSection?.classList.contains('border-border')).toBe(true);

    for (const id of [
      'enable-agent',
      'use-review-md',
      'skip-bot-prs',
      'auto-resolve-fixed-threads',
    ]) {
      const control = container.querySelector<HTMLElement>(`#${id}`);
      const row = control?.parentElement;
      expect(control).not.toBeNull();
      expect(row).not.toBeNull();
      expect(row?.classList.contains('items-center')).toBe(true);
      expect(row?.classList.contains('justify-between')).toBe(true);
      expect(row?.classList.contains('gap-3')).toBe(true);
      expect(row?.classList.contains('min-h-11')).toBe(true);
      expect(row?.classList.contains('sm:min-h-9')).toBe(true);
      expect(row?.classList.contains('border')).toBe(false);
      expect(row?.classList.contains('rounded-lg')).toBe(false);

      const label = container.querySelector<HTMLLabelElement>(`label[for="${id}"]`);
      expect(label).not.toBeNull();
      expect(row?.contains(label)).toBe(true);

      const description = container.querySelector<HTMLElement>(`#${id}-description`);
      expect(description?.tagName).toBe('P');
      expect(row?.contains(description)).toBe(false);
      expect(row?.parentElement?.contains(description)).toBe(true);
      expect(row?.parentElement?.classList.contains('border')).toBe(false);
      expect(row?.parentElement?.classList.contains('rounded-lg')).toBe(false);
    }

    let ancestor = container.querySelector<HTMLElement>('#enable-agent')?.parentElement;
    let hasReadingColumn = false;
    while (ancestor && ancestor !== container) {
      if (ancestor.classList.contains('max-w-3xl')) hasReadingColumn = true;
      ancestor = ancestor.parentElement;
    }
    expect(hasReadingColumn).toBe(true);

    const repositoriesLabel = Array.from(container.querySelectorAll('label')).find(
      label => label.textContent?.trim() === 'Repositories'
    );
    const repositoriesHeader = repositoriesLabel?.parentElement?.parentElement;
    expect(repositoriesHeader).not.toBeNull();
    expect(repositoriesHeader?.classList.contains('flex-col')).toBe(true);
    expect(repositoriesHeader?.classList.contains('sm:flex-row')).toBe(true);
    expect(repositoriesHeader?.classList.contains('gap-3')).toBe(true);
  });

  it('renders repository loading and retryable error states', async () => {
    queryStates.repos = { data: undefined, isLoading: true, error: null };
    await renderForm({ platform: 'github' });
    expect(container.textContent).toContain('Loading repositories');
    expect(
      Array.from(container.querySelectorAll('[role="status"]')).some(status =>
        status.textContent?.includes('Fetching the repositories GitHub can access')
      )
    ).toBe(true);
    expect(coverageStatus().textContent).toBe('Checking coverage');
    expect(coverageStatus().getAttribute('role')).toBe('status');
    expect(coverageStatus().getAttribute('aria-live')).toBe('polite');
    expect(coverageStatus().getAttribute('data-variant')).toBe('secondary');
    expect(repositoriesHelperText()).toBe(
      'Checking which repositories GitHub can access before confirming automatic review coverage.'
    );

    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;

    queryStates.repos = {
      data: undefined,
      isLoading: false,
      error: Object.assign(new Error('Temporary failure'), {
        data: { code: 'INTERNAL_SERVER_ERROR' },
      }),
    };
    await renderForm({ platform: 'github' });

    expect(container.textContent).toContain('Could not load repositories');
    expect(coverageStatus().textContent).toBe('Coverage unavailable');
    expect(coverageStatus().getAttribute('data-variant')).toBe('destructive');
    expect(repositoriesHelperText()).toBe(
      'Automatic review coverage is unavailable until the repository list loads.'
    );
    const retry = buttonByText('Try again');
    expect(retry.className).toContain('min-h-11');
    expect(retry.className).toContain('sm:min-h-9');
  });

  it('shows permanent guidance without retry when the repository listing exceeds the budget', async () => {
    queryStates.repos = {
      data: undefined,
      isLoading: false,
      error: Object.assign(
        new Error('This GitHub installation has more repositories than Kilo can list.'),
        { data: { code: 'PAYLOAD_TOO_LARGE' } }
      ),
    };

    await renderForm({ platform: 'github' });

    expect(container.textContent).toContain('Could not load repositories');
    expect(container.textContent).toContain(
      'This GitHub installation has more repositories than Kilo can list.'
    );
    expect(container.textContent).not.toContain('You do not have access to this repository list');
    expect(container.textContent).not.toContain('Retry');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent?.trim() === 'Try again'
      )
    ).toBe(false);
  });

  it('lets a read-only organization member retry loading the repository list', async () => {
    queryStates.repos = {
      data: undefined,
      isLoading: false,
      error: Object.assign(new Error('Temporary failure'), {
        data: { code: 'INTERNAL_SERVER_ERROR' },
      }),
    };

    await renderForm({ canManage: false, platform: 'github' });

    const retry = buttonByText('Try again');
    expect(retry.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      retry.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('shows actionable connection guidance instead of raw backend error text when disconnected', async () => {
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: false,
        errorMessage: 'No GitHub integration found for this user',
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    expect(container.textContent).toContain('GitHub integration is not connected');
    expect(container.textContent).toContain(
      'Please connect GitHub in the Integrations page to configure repository selection.'
    );
    expect(container.textContent).not.toContain('No GitHub integration found for this user');
  });

  it('wraps repository status alert titles instead of clipping them on narrow screens', async () => {
    queryStates.repos = {
      data: { ...repositories, integrationInstalled: false },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });
    expect(container.textContent).toContain('GitHub integration is not connected');
    const githubTitle = container.querySelector<HTMLElement>('[data-slot="alert-title"]');
    expect(githubTitle?.textContent).toBe('GitHub integration is not connected');
    expect(githubTitle?.className).toContain('line-clamp-none');
    expect(githubTitle?.className).not.toContain('line-clamp-1');

    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;

    await renderForm({ platform: 'gitlab' });
    expect(container.textContent).toContain('GitLab integration is not connected');
    const gitlabTitle = container.querySelector<HTMLElement>('[data-slot="alert-title"]');
    expect(gitlabTitle?.textContent).toBe('GitLab integration is not connected');
    expect(gitlabTitle?.className).toContain('line-clamp-none');
    expect(gitlabTitle?.className).not.toContain('line-clamp-1');
  });

  it('meets mobile touch targets and avoids nested interactive content in labels', async () => {
    queryStates.config = {
      data: { ...organizationConfig, repositorySelectionMode: 'selected' },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    const describedByFor: Record<string, string> = {
      'enable-agent': 'enable-agent-description',
      'review-scope-all': 'review-scope-all-description',
      'review-scope-selected': 'review-scope-selected-description',
      'use-review-md': 'use-review-md-description',
      'auto-resolve-fixed-threads': 'auto-resolve-fixed-threads-description',
      security: 'focus-area-security-description',
      balanced: 'review-style-balanced-description',
    };

    for (const id of [
      'enable-agent',
      'review-scope-all',
      'review-scope-selected',
      'use-review-md',
      'auto-resolve-fixed-threads',
      'security',
      'balanced',
    ]) {
      const label = container.querySelector<HTMLLabelElement>(`label[for="${id}"]`);
      expect(label).not.toBeNull();
      expect(label?.className).toContain('min-h-11');
      expect(label?.className).toContain('sm:min-h-9');
      expect(label?.querySelector('a, button, input, select, textarea')).toBeNull();

      const descriptionId = describedByFor[id];
      expect(descriptionId).toBeDefined();
      const control = container.querySelector<HTMLElement>(`#${id}`);
      expect(control?.getAttribute('aria-describedby')).toBe(descriptionId);
      expect(container.querySelector(`#${descriptionId}`)).not.toBeNull();
      expect(label?.querySelector(`#${descriptionId}`)).toBeNull();
    }

    const saveButton = buttonByText('Save Configuration');
    expect(saveButton.className).toContain('min-h-11');
    expect(saveButton.className).toContain('sm:min-h-9');
    expect(saveButton.className).toContain('focus-visible:ring');

    const refreshButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh repositories"]'
    );
    expect(refreshButton?.className).toContain('min-h-11');
    expect(refreshButton?.className).toContain('sm:min-h-9');

    const selectTriggers = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid="select-trigger"]')
    );
    expect(selectTriggers.length).toBeGreaterThan(0);
    for (const trigger of selectTriggers) {
      expect(trigger.className).toContain('min-h-11');
      expect(trigger.className).toContain('sm:min-h-9');
    }

    const modelCombobox = container.querySelector<HTMLElement>('[data-testid="model-combobox"]');
    expect(modelCombobox?.className).toContain('min-h-11');
    expect(modelCombobox?.className).toContain('sm:min-h-9');

    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;

    await renderForm({ platform: 'gitlab' });

    const autoConfigureLabel = container.querySelector<HTMLLabelElement>(
      'label[for="auto-configure-webhooks"]'
    );
    expect(autoConfigureLabel).not.toBeNull();
    expect(autoConfigureLabel?.className).toContain('min-h-11');
    expect(autoConfigureLabel?.className).toContain('sm:min-h-9');
    expect(autoConfigureLabel?.querySelector('a, button, input, select, textarea')).toBeNull();
    expect(
      container
        .querySelector<HTMLElement>('#auto-configure-webhooks')
        ?.getAttribute('aria-describedby')
    ).toBe('auto-configure-webhooks-description');
    expect(autoConfigureLabel?.querySelector('#auto-configure-webhooks-description')).toBeNull();

    for (const text of ['Save Configuration', 'Set up webhooks']) {
      const button = buttonByText(text);
      expect(button.className).toContain('min-h-11');
      expect(button.className).toContain('sm:min-h-9');
      expect(button.className).toContain('focus-visible:ring');
    }

    const manualSetupButton = buttonByText('Show manual webhook setup instructions');
    expect(manualSetupButton.className).toContain('min-h-11');
    expect(manualSetupButton.className).toContain('sm:min-h-9');
    await act(async () => {
      manualSetupButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    const copyUrlButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy webhook URL"]'
    );
    expect(copyUrlButton?.className).toContain('min-h-11');
    expect(copyUrlButton?.className).toContain('min-w-11');
    expect(copyUrlButton?.className).toContain('sm:min-h-9');
    let manualWebhookRegion = copyUrlButton?.parentElement ?? null;
    while (manualWebhookRegion && !manualWebhookRegion.classList.contains('bg-surface-inset')) {
      manualWebhookRegion = manualWebhookRegion.parentElement;
    }
    expect(manualWebhookRegion).not.toBeNull();
    expect(manualWebhookRegion?.classList.contains('border')).toBe(false);
  });

  it('reserves the primary button style for Save Configuration when connected', async () => {
    await renderForm({ platform: 'github' });

    expect(buttonByText('Save Configuration').getAttribute('data-variant')).toBe('default');
  });

  it('demotes Save Configuration to secondary while the integration is disconnected', async () => {
    queryStates.repos = {
      data: { ...repositories, integrationInstalled: false },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    const saveButton = buttonByText('Save Configuration');
    expect(saveButton.getAttribute('data-variant')).toBe('secondary');
    expect(saveButton.disabled).toBe(false);
  });

  it('demotes Save Configuration when the explicit integrationConnected override is false', async () => {
    await renderForm({ platform: 'github', integrationConnected: false });
    expect(buttonByText('Save Configuration').getAttribute('data-variant')).toBe('secondary');
  });

  it('keeps Save Configuration primary when the explicit integrationConnected override is true', async () => {
    queryStates.repos = { data: undefined, isLoading: true, error: null };
    await renderForm({ platform: 'github', integrationConnected: true });
    expect(buttonByText('Save Configuration').getAttribute('data-variant')).toBe('default');
  });

  it('keeps Save Configuration primary in local development mode without an installed integration', async () => {
    queryStates.repos = {
      data: { ...repositories, integrationInstalled: false },
      isLoading: false,
      error: null,
    };
    await renderForm({ platform: 'github', localCodeReviewDevelopmentEnabled: true });
    expect(buttonByText('Save Configuration').getAttribute('data-variant')).toBe('default');
  });

  it('keeps Save Configuration primary in local development mode while repositories are loading', async () => {
    queryStates.repos = { data: undefined, isLoading: true, error: null };
    await renderForm({ platform: 'gitlab', localCodeReviewDevelopmentEnabled: true });
    expect(buttonByText('Save Configuration').getAttribute('data-variant')).toBe('default');
  });

  it('keeps Save Configuration secondary when an upstream connected status disagrees with the repository response', async () => {
    // A disconnected repository response wins even if an upstream status still reports connected,
    // so the visible "integration is not connected" warning never sits beside a yellow primary CTA.
    queryStates.repos = {
      data: { ...repositories, integrationInstalled: false },
      isLoading: false,
      error: null,
    };
    await renderForm({ platform: 'github', integrationConnected: true });
    expect(buttonByText('Save Configuration').getAttribute('data-variant')).toBe('secondary');
  });

  it('keeps Save Configuration secondary while repositories are still loading', async () => {
    queryStates.repos = { data: undefined, isLoading: true, error: null };

    await renderForm({ platform: 'github' });

    expect(buttonByText('Save Configuration').getAttribute('data-variant')).toBe('secondary');
  });

  it('uses neutral borders for unselected radios and brand yellow only for the selected option', async () => {
    await renderForm({ platform: 'github' });

    const radios = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
    );
    expect(radios.length).toBeGreaterThan(1);
    const selected = radios.filter(radio => radio.getAttribute('aria-checked') === 'true');
    const unselected = radios.filter(radio => radio.getAttribute('aria-checked') === 'false');
    expect(selected.length).toBeGreaterThan(0);
    expect(unselected.length).toBeGreaterThan(0);

    for (const radio of selected) {
      expect(radio.className).toContain('border-primary');
      expect(radio.className).not.toContain('border-border-strong');
    }
    for (const radio of unselected) {
      expect(radio.className).toContain('border-border-strong');
      expect(radio.className).not.toContain('border-primary');
    }
  });

  it('disables the repository-list query only when explicitly disconnected without local development', async () => {
    await renderForm({ platform: 'github', integrationConnected: false });
    const disconnectedRepoQueries = mockQueryOptions.filter(option => option.__query === 'repos');
    expect(disconnectedRepoQueries.length).toBeGreaterThan(0);
    expect(disconnectedRepoQueries.every(option => option.enabled === false)).toBe(true);

    unmountForm();
    mockQueryOptions.length = 0;

    await renderForm({ platform: 'github', integrationConnected: true });
    expect(
      mockQueryOptions
        .filter(option => option.__query === 'repos')
        .every(option => option.enabled === true)
    ).toBe(true);

    unmountForm();
    mockQueryOptions.length = 0;

    await renderForm({ platform: 'github' });
    expect(
      mockQueryOptions
        .filter(option => option.__query === 'repos')
        .every(option => option.enabled === true)
    ).toBe(true);

    unmountForm();
    mockQueryOptions.length = 0;

    await renderForm({
      platform: 'gitlab',
      integrationConnected: false,
      localCodeReviewDevelopmentEnabled: true,
    });
    expect(
      mockQueryOptions
        .filter(option => option.__query === 'repos')
        .every(option => option.enabled === true)
    ).toBe(true);
  });

  it('reports disconnected coverage and overrides cached repository data for the status and picker', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github', integrationConnected: false });

    expect(coverageStatus().textContent).toBe('Connection required');
    expect(coverageStatus().getAttribute('role')).toBe('status');
    expect(coverageStatus().getAttribute('aria-live')).toBe('polite');
    expect(coverageStatus().getAttribute('data-variant')).toBe('warning');
    expect(repositoriesHelperText()).toBe(
      'GitHub is not connected, so no pull requests are reviewed automatically.'
    );
    expect(repositoriesHelperText()).not.toContain('is reviewed automatically');
    expect(container.textContent).toContain('GitHub integration is not connected');
    expect(container.querySelector('input[placeholder="Search repositories..."]')).toBeNull();
    expect(container.querySelector('#repo-1')).toBeNull();
  });

  it('reports reviews off with All repositories without claiming coverage is active', async () => {
    queryStates.config = {
      data: { ...organizationConfig, isEnabled: false, repositorySelectionMode: 'all' },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: { ...repositories, integrationInstalled: true },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github', integrationConnected: true });

    expect(coverageStatus().textContent).toBe('Reviews are off');
    expect(coverageStatus().getAttribute('data-variant')).toBe('secondary');
    expect(repositoriesHelperText()).toBe(
      'Code Reviewer is off, so no repositories are reviewed automatically. When enabled, every repository the GitHub integration can access will be reviewed.'
    );
    expect(repositoriesHelperText()).not.toContain('is reviewed automatically');
  });

  it('reports active coverage with All repositories only when connected and enabled', async () => {
    queryStates.config = {
      data: { ...organizationConfig, isEnabled: true, repositorySelectionMode: 'all' },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: { ...repositories, integrationInstalled: true },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github', integrationConnected: true });

    expect(coverageStatus().textContent).toBe('Reviews active');
    expect(coverageStatus().getAttribute('data-variant')).toBe('new');
    expect(repositoriesHelperText()).toBe(
      'Every repository the GitHub integration can access is reviewed automatically, including repositories added later.'
    );
    expect(container.querySelector('#enable-agent-description')?.textContent).toContain(
      'Reviews are active for every repository GitHub can access.'
    );
  });

  it('warns when Only selected repositories has zero accessible repositories chosen', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github', integrationConnected: true });

    expect(coverageStatus().textContent).toBe('No repositories selected');
    expect(coverageStatus().getAttribute('data-variant')).toBe('warning');
    expect(repositoriesHelperText()).toBe(
      'No repositories are selected for automatic reviews. Select at least one accessible repository below to start reviewing pull requests.'
    );
    const warnings = Array.from(
      container.querySelectorAll<HTMLElement>('[data-variant="warning"]')
    );
    expect(
      warnings.some(warning =>
        warning.textContent?.includes(
          'No repositories are chosen under Only selected repositories, so no pull requests will be reviewed automatically until at least one accessible repository is selected.'
        )
      )
    ).toBe(true);
  });

  it('keeps active coverage on the saved scope while drafting a zero-repository selection', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'all',
        selectedRepositoryIds: [],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github', integrationConnected: true });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#review-scope-selected')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(coverageStatus().textContent).toBe('Reviews active');
    expect(repositoriesHelperText()).toBe(
      'Every repository the GitHub integration can access is reviewed automatically, including repositories added later.'
    );
    expect(container.querySelector('[data-testid="unsaved-scope-note"]')?.textContent).toContain(
      'automatic review coverage updates after you save'
    );
    expect(container.textContent).toContain(
      'You chose Only selected repositories with no accessible repositories selected. After you save, no pull requests will be reviewed automatically until at least one repository is selected.'
    );
  });

  it('keeps empty-selection coverage on the saved scope while drafting All repositories', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github', integrationConnected: true });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#review-scope-all')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(coverageStatus().textContent).toBe('No repositories selected');
    expect(repositoriesHelperText()).toBe(
      'No repositories are selected in the saved scope. Save the All repositories scope to start reviewing pull requests.'
    );
    expect(repositoriesHelperText()).not.toContain('below');
    expect(container.querySelector('[data-testid="unsaved-scope-note"]')).not.toBeNull();
    expect(container.textContent).not.toContain(
      'You chose Only selected repositories with no accessible repositories selected.'
    );
  });

  it('preserves unsaved scope edits when config data refetches with a new object reference', async () => {
    const savedConfig = {
      ...organizationConfig,
      isEnabled: true,
      repositorySelectionMode: 'selected' as const,
      selectedRepositoryIds: [1],
    };
    queryStates.config = { data: savedConfig, isLoading: false, error: null };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github', integrationConnected: true });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#review-scope-all')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="unsaved-scope-note"]')).not.toBeNull();

    queryStates.config = { data: { ...savedConfig }, isLoading: false, error: null };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(container.querySelector('[data-testid="unsaved-scope-note"]')).not.toBeNull();
    expect(container.querySelector('#review-scope-all')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('#review-scope-selected')?.getAttribute('aria-checked')).toBe(
      'false'
    );
  });

  it('hydrates a new context even when draft preservation was armed by a toggle', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [
          { id: 1, name: 'repo', fullName: 'acme/repo', private: false },
          { id: 2, name: 'other', fullName: 'acme/other', private: false },
        ],
      },
      isLoading: false,
      error: null,
    };
    mockToggle.mockResolvedValueOnce({ isEnabled: false, skippedRepositories: [] });

    await renderForm({ platform: 'github', integrationConnected: true });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#review-scope-all')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="unsaved-scope-note"]')).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();
    expect(mockToggle).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', isEnabled: false })
    );

    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: false,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [2],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-2',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(container.querySelector('#review-scope-selected')?.getAttribute('aria-checked')).toBe(
      'true'
    );
    expect(container.textContent).toContain('1 of 2 repositories selected');
  });

  it('clears draft dirtiness after saving normalized input and a same-context refetch', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: false,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
        reviewGuidelineSourceRepositories: ['acme/repo'],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };
    mockPatch.mockResolvedValueOnce({ webhookSync: null });
    mockToggle.mockResolvedValueOnce({ isEnabled: true, skippedRepositories: [] });

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, ' acme/repo \n\n acme/two ');
    await flush();

    await act(async () => {
      buttonByText('Save Configuration').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewGuidelineSourceRepositories: ['acme/repo', 'acme/two'],
      })
    );

    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: false,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
        reviewGuidelineSourceRepositories: ['acme/repo', 'acme/two'],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(container.querySelector<HTMLTextAreaElement>('#review-guideline-sources')?.value).toBe(
      'acme/repo\nacme/two'
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockToggle).toHaveBeenCalledTimes(1);
  });

  it('starts clean after hydrating saved overrides, council settings, and exclusions', async () => {
    const savedConfig = {
      ...organizationConfig,
      isEnabled: false,
      reviewStyle: 'strict',
      focusAreas: ['security'],
      thinkingEffort: 'unsupported-effort',
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: [1],
      repositoryModelOverrides: [
        {
          repositoryId: 1,
          repoFullName: 'acme/repo',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: 'high',
        },
        {
          repositoryId: 'ignored',
          repoFullName: 'acme/ignored',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: null,
        },
      ],
      excludedBaseBranches: ['develop'],
      repositoryExcludedBaseBranches: [
        { repositoryId: 1, repoFullName: 'acme/repo', branches: ['release/*'] },
        {
          repositoryId: 'ignored',
          repoFullName: 'acme/ignored',
          branches: ['legacy/*'],
        },
      ],
      council: {
        enabled: true,
        aggregation_strategy: 'unanimous',
        specialists: [
          {
            id: 'security',
            role: 'security',
            name: 'Security',
            enabled: true,
            required: false,
            lens: 'Review risky changes.',
          },
          {
            id: 'performance',
            role: 'performance',
            name: 'Performance',
            enabled: true,
            required: false,
            lens: 'Review slow paths.',
          },
        ],
        required_labels: ['council', 'deep'],
      },
      councilEnabledRepositoryIds: [1, 'ignored'],
      disableReviewMd: true,
      reviewGuidelineSourceRepositories: ['acme/repo'],
    };
    queryStates.config = { data: savedConfig, isLoading: false, error: null };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };
    mockPatch.mockResolvedValue({ webhookSync: null });
    mockToggle.mockResolvedValue({ isEnabled: false, skippedRepositories: [] });

    await renderForm({
      platform: 'github',
      councilUiEnabled: true,
      integrationConnected: true,
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockPatch).not.toHaveBeenCalled();
    expect(mockToggle).toHaveBeenCalledTimes(1);

    queryStates.config = { data: { ...savedConfig }, isLoading: false, error: null };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          councilUiEnabled: true,
          integrationConnected: true,
        })
      );
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockPatch).not.toHaveBeenCalled();
    expect(mockToggle).toHaveBeenCalledTimes(2);
  });

  it('normalizes saved overrides, council settings, and exclusions through one helper', () => {
    const source: SavedReviewConfigSource = {
      reviewStyle: 'strict',
      focusAreas: ['security'],
      customInstructions: '   ',
      modelSlug: 'anthropic/claude-sonnet-4',
      thinkingEffort: 'unsupported-effort',
      gateThreshold: null,
      repositorySelectionMode: null,
      repositoryModelOverrides: [
        {
          repositoryId: 1,
          repoFullName: 'acme/repo',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: 'high',
        },
        {
          repositoryId: 'ignored',
          repoFullName: 'acme/ignored',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: null,
        },
      ],
      excludedBaseBranches: ['develop'],
      repositoryExcludedBaseBranches: [
        { repositoryId: 1, repoFullName: 'acme/repo', branches: ['release/*'] },
        { repositoryId: 'ignored', repoFullName: 'acme/ignored', branches: ['legacy/*'] },
      ],
      council: {
        enabled: true,
        aggregation_strategy: 'unanimous',
        specialists: [
          {
            id: 'security',
            role: 'security',
            name: 'Security',
            enabled: true,
            required: false,
            lens: 'Review risky changes.',
          },
        ],
        required_labels: ['council', 'deep'],
      },
      councilEnabledRepositoryIds: [1, 'ignored'],
      disableReviewMd: true,
      reviewGuidelineSourceRepositories: ['acme/repo'],
      skipBotPullRequests: null,
      autoResolveFixedThreads: null,
      sandboxAllocation: null,
    };

    const normalized: NormalizedSavedReviewConfig = normalizeSavedConfig(source, {
      selectionModePicker: true,
      selectedRepositoryIds: [1],
      modelOptions: [],
      isCatalogLoaded: true,
    });

    expect(normalized.thinkingEffort).toBeNull();
    expect(normalized.hasCustomInstructions).toBe(false);
    expect(normalized.repositoryModelOverrides).toEqual(
      new Map([
        [
          1,
          {
            repoFullName: 'acme/repo',
            modelSlug: 'openai/gpt-5',
            thinkingEffort: 'high',
          },
        ],
      ])
    );
    expect(normalized.repositoryExcludedBaseBranches).toEqual([
      { repositoryId: 1, repoFullName: 'acme/repo', branches: ['release/*'] },
    ]);
    expect(normalized.councilAggregation).toBe('unanimous');
    expect(normalized.councilRequiredLabelsInput).toBe('council, deep');
    expect(normalized.councilEnabledRepositoryIds).toEqual(new Set([1]));
    expect(normalized.repositorySelectionMode).toBe('all');
    expect(normalized.useReviewMd).toBe(false);
    expect(normalized.guidelineSourcesInput).toBe('acme/repo');
    expect(normalized.skipBotPullRequests).toBe(true);
    expect(normalized.autoResolveFixedThreads).toBe(false);
  });

  it('keeps a valid saved thinking effort for a non-default saved model and starts clean', async () => {
    mockModelOptions = [
      { id: '~deepseek/deepseek-flash-latest', name: 'DeepSeek', variants: [] },
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', variants: ['low', 'high'] },
    ];
    const savedConfig = {
      ...organizationConfig,
      isEnabled: false,
      modelSlug: 'anthropic/claude-sonnet-4',
      thinkingEffort: 'high',
    };
    queryStates.config = { data: savedConfig, isLoading: false, error: null };
    mockPatch.mockResolvedValue({ webhookSync: null });
    mockToggle.mockResolvedValue({ isEnabled: false, skippedRepositories: [] });

    await renderForm({ platform: 'github', integrationConnected: true });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockPatch).not.toHaveBeenCalled();
    expect(mockToggle).toHaveBeenCalledTimes(1);
  });

  it('enables with unsaved edits in a single organization patch mutation', async () => {
    const order: string[] = [];
    const enabledConfig = {
      ...organizationConfig,
      isEnabled: true,
      reviewGuidelineSourceRepositories: ['acme/repo'],
    };
    mockPatch.mockImplementationOnce(async () => {
      order.push('patch');
      return { webhookSync: null, isEnabled: true, skippedRepositories: [], config: enabledConfig };
    });

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(order).toEqual(['patch']);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        isEnabled: true,
        reviewGuidelineSourceRepositories: ['acme/repo'],
      })
    );
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(mockSetQueryData).toHaveBeenCalledWith(['org.config'], enabledConfig);
  });

  it('enables with unsaved edits in a single personal patch mutation', async () => {
    const order: string[] = [];
    const enabledConfig = {
      ...organizationConfig,
      isEnabled: true,
      reviewGuidelineSourceRepositories: ['acme/repo'],
    };
    mockPatch.mockImplementationOnce(async () => {
      order.push('patch');
      return { webhookSync: null, isEnabled: true, skippedRepositories: [], config: enabledConfig };
    });

    await renderForm({ organizationId: undefined, platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(order).toEqual(['patch']);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        isEnabled: true,
        reviewGuidelineSourceRepositories: ['acme/repo'],
      })
    );
    expect(mockPatch).toHaveBeenCalledWith(
      expect.not.objectContaining({ organizationId: expect.anything() })
    );
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(mockSetQueryData).toHaveBeenCalledWith(['personal.config'], enabledConfig);
  });

  it('ignores an in-flight save response after the organization scope changes', async () => {
    let resolvePatch: ((value: unknown) => void) | undefined;
    const oldScopeConfig = { ...organizationConfig, reviewStyle: 'strict' };
    mockPatch.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePatch = resolve;
        })
    );

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      buttonByText('Save Configuration').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    queryStates.config = { data: oldScopeConfig, isLoading: false, error: null };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-2',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    await act(async () => {
      resolvePatch?.({ webhookSync: null, config: oldScopeConfig });
      await Promise.resolve();
    });
    await flush();

    expect(mockSetQueryData).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalledWith('Review configuration saved');
  });

  it('passes allowPartialEnable when enabling with unsaved edits on GitLab', async () => {
    const enabledConfig = { ...organizationConfig, isEnabled: true };
    mockPatch.mockResolvedValueOnce({
      webhookSync: null,
      isEnabled: true,
      skippedRepositories: [{ projectId: 202, repoFullName: 'group/broken', reason: 'HTTP 500' }],
      config: enabledConfig,
    });

    await renderForm({ platform: 'gitlab', integrationConnected: true });
    const reviewMdSwitch = container.querySelector<HTMLButtonElement>('#use-review-md');
    if (!reviewMdSwitch) throw new Error('REVIEW.md switch missing');
    await act(async () => {
      reviewMdSwitch.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        platform: 'gitlab',
        isEnabled: true,
        allowPartialEnable: true,
      })
    );
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockToast.warning).toHaveBeenCalledWith(
      'Code Reviewer enabled with skipped repositories',
      expect.objectContaining({ description: expect.stringContaining('1 repository was') })
    );
  });

  it('hydrates server-adjusted config after save-and-enable clears draft dirtiness', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: false,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1, 2],
        reviewGuidelineSourceRepositories: ['acme/repo'],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [
          { id: 1, name: 'repo', fullName: 'acme/repo', private: false },
          { id: 2, name: 'other', fullName: 'acme/other', private: false },
        ],
      },
      isLoading: false,
      error: null,
    };
    mockPatch.mockResolvedValueOnce({
      webhookSync: null,
      isEnabled: true,
      skippedRepositories: [{ projectId: 2, repoFullName: 'acme/other', reason: 'no access' }],
    });

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, ' acme/repo \n\n acme/two ');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
        reviewGuidelineSourceRepositories: ['acme/repo', 'acme/two'],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(container.querySelector<HTMLTextAreaElement>('#review-guideline-sources')?.value).toBe(
      'acme/repo\nacme/two'
    );
    expect(container.querySelector('[data-testid="unsaved-scope-note"]')).toBeNull();
    expect(container.textContent).toContain('1 of 2 repositories selected');
  });

  it('preserves the draft when a stale same-context refetch arrives during save-and-enable', async () => {
    let resolvePatch: (value: unknown) => void = () => {};
    mockPatch.mockImplementationOnce(
      () =>
        new Promise<unknown>(resolve => {
          resolvePatch = resolve;
        })
    );

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, ' acme/repo \n\n acme/two ');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);
    expect(mockPatch).toHaveBeenCalledTimes(1);

    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: false,
        reviewGuidelineSourceRepositories: ['acme/repo'],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(container.querySelector<HTMLTextAreaElement>('#review-guideline-sources')?.value).toBe(
      ' acme/repo \n\n acme/two '
    );

    await act(async () => {
      resolvePatch({ webhookSync: null });
      await Promise.resolve();
    });
    await flush(6);
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });

  it('clears the save-and-enable snapshot when the user edits during the flow', async () => {
    let resolveRefetch: (value: { data: undefined }) => void = () => {};
    mockPatch.mockResolvedValueOnce({ webhookSync: null });
    mockRefetch.mockImplementationOnce(
      () =>
        new Promise<unknown>(resolve => {
          resolveRefetch = resolve;
        })
    );

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, ' acme/repo \n\n acme/two ');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);
    expect(mockRefetch).toHaveBeenCalledTimes(1);

    setFieldValue(guidelineSources, 'acme/repo\nacme/two\nacme/three');
    await flush();

    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        reviewGuidelineSourceRepositories: ['acme/repo'],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      resolveRefetch({ data: undefined });
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector<HTMLTextAreaElement>('#review-guideline-sources')?.value).toBe(
      'acme/repo\nacme/two\nacme/three'
    );

    const restoredGuidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!restoredGuidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(restoredGuidelineSources, 'acme/repo\nacme/two');
    await flush();

    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        reviewGuidelineSourceRepositories: ['acme/repo'],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(container.querySelector<HTMLTextAreaElement>('#review-guideline-sources')?.value).toBe(
      'acme/repo\nacme/two'
    );
  });

  it('keeps the saved config and reports an enable failure from the combined save-and-enable response', async () => {
    const savedConfig = {
      ...organizationConfig,
      reviewGuidelineSourceRepositories: ['acme/repo'],
    };
    mockPatch.mockResolvedValueOnce({
      webhookSync: null,
      isEnabled: false,
      skippedRepositories: [],
      config: savedConfig,
      enableError: {
        code: 'PRECONDITION_FAILED',
        message: 'Connect an active GitLab integration before configuring Code Reviewer',
      },
    });

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(mockSetQueryData).toHaveBeenCalledWith(['org.config'], savedConfig);
    expect(mockToast.success).toHaveBeenCalledWith('Review configuration saved');
    expect(mockToast.success).not.toHaveBeenCalledWith('Code Reviewer enabled');
    expect(mockToast.error).toHaveBeenCalledWith(
      'Failed to toggle Code Reviewer',
      expect.objectContaining({
        description: 'Connect an active GitLab integration before configuring Code Reviewer',
      })
    );
  });

  it('disarms toggle hydration when the cache update returns the previous config reference', async () => {
    const initialConfig = {
      ...organizationConfig,
      isEnabled: false,
      reviewGuidelineSourceRepositories: [],
    };
    queryStates.config = { data: initialConfig, isLoading: false, error: null };
    mockPatch.mockResolvedValueOnce({
      webhookSync: null,
      isEnabled: true,
      skippedRepositories: [],
      config: { ...initialConfig, isEnabled: true },
    });
    // TanStack Query structural sharing returns the old reference for a deeply
    // equal payload, so the hydration effect never runs for the update itself.
    mockSetQueryData.mockReturnValueOnce(initialConfig);

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    queryStates.config = {
      data: {
        ...initialConfig,
        isEnabled: true,
        reviewGuidelineSourceRepositories: ['server/adjusted'],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(container.querySelector<HTMLTextAreaElement>('#review-guideline-sources')?.value).toBe(
      'acme/repo'
    );
  });

  it('disarms toggle hydration when the fallback refetch returns the cached config reference', async () => {
    const initialConfig = {
      ...organizationConfig,
      isEnabled: false,
      reviewGuidelineSourceRepositories: [],
    };
    queryStates.config = { data: initialConfig, isLoading: false, error: null };
    mockPatch.mockResolvedValueOnce({
      webhookSync: null,
      isEnabled: true,
      skippedRepositories: [],
    });
    mockRefetch.mockResolvedValueOnce({ data: initialConfig });

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);
    expect(mockRefetch).toHaveBeenCalledTimes(1);

    queryStates.config = {
      data: {
        ...initialConfig,
        isEnabled: true,
        reviewGuidelineSourceRepositories: ['server/adjusted'],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(container.querySelector<HTMLTextAreaElement>('#review-guideline-sources')?.value).toBe(
      'acme/repo'
    );
  });

  it('hydrates a new config reference from the fallback refetch despite a stale render config', async () => {
    const initialConfig = {
      ...organizationConfig,
      isEnabled: false,
      reviewGuidelineSourceRepositories: [],
    };
    const refreshedConfig = {
      ...organizationConfig,
      isEnabled: true,
      reviewGuidelineSourceRepositories: ['acme/repo'],
    };
    queryStates.config = { data: initialConfig, isLoading: false, error: null };
    mockPatch.mockResolvedValueOnce({
      webhookSync: null,
      isEnabled: true,
      skippedRepositories: [],
    });
    mockRefetch.mockImplementationOnce(async () => {
      queryStates.config = { data: refreshedConfig, isLoading: false, error: null };
      return { data: refreshedConfig };
    });

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);
    await act(async () => {
      root?.render(
        createElement(ReviewConfigForm, {
          organizationId: 'org-1',
          platform: 'github',
          integrationConnected: true,
        })
      );
    });
    await flush();

    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLTextAreaElement>('#review-guideline-sources')?.value).toBe(
      'acme/repo'
    );
    expect(container.querySelector('[data-testid="unsaved-scope-note"]')).toBeNull();
  });

  it('does not toggle or refetch when the combined save-and-enable request fails', async () => {
    mockPatch.mockRejectedValueOnce(new Error('Enable failed'));

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      'Failed to save configuration',
      expect.objectContaining({ description: 'Enable failed' })
    );
  });

  it('skips toggle and refetch on save failure and resets the flag for standalone saves', async () => {
    mockPatch.mockRejectedValueOnce(new Error('Save failed'));
    mockRefetch.mockResolvedValueOnce({ data: undefined });

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      'Failed to save configuration',
      expect.objectContaining({ description: 'Save failed' })
    );

    mockPatch.mockResolvedValueOnce({ webhookSync: null });
    await act(async () => {
      buttonByText('Save Configuration').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(mockPatch).toHaveBeenCalledTimes(2);
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('keeps refetching after standalone saves when the response omits config', async () => {
    const order: string[] = [];
    mockPatch.mockImplementationOnce(async () => {
      order.push('patch');
      return { webhookSync: null };
    });
    mockRefetch.mockImplementationOnce(async () => {
      order.push('refetch');
      return { data: undefined };
    });

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      buttonByText('Save Configuration').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(order).toEqual(['patch', 'refetch']);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('updates the config query cache from a save response without refetching', async () => {
    const savedConfig = {
      ...organizationConfig,
      reviewGuidelineSourceRepositories: ['acme/repo'],
    };
    mockPatch.mockResolvedValueOnce({
      webhookSync: null,
      config: savedConfig,
    });

    await renderForm({ platform: 'github', integrationConnected: true });
    const guidelineSources = container.querySelector<HTMLTextAreaElement>(
      '#review-guideline-sources'
    );
    if (!guidelineSources) throw new Error('Guideline sources textarea missing');
    setFieldValue(guidelineSources, 'acme/repo');
    await flush();

    await act(async () => {
      buttonByText('Save Configuration').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(mockSetQueryData).toHaveBeenCalledWith(['org.config'], savedConfig);
  });

  it('updates the config query cache from a toggle response without refetching', async () => {
    const enabledConfig = { ...organizationConfig, isEnabled: true };
    mockToggle.mockResolvedValueOnce({
      isEnabled: true,
      skippedRepositories: [],
      config: enabledConfig,
    });

    await renderForm({ platform: 'github', integrationConnected: true });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('#enable-agent')
        ?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush(6);

    expect(mockToggle).toHaveBeenCalledTimes(1);
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(mockSetQueryData).toHaveBeenCalledWith(['org.config'], enabledConfig);
  });

  it('drops GitLab manually added projects from draft coverage after deselection', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
        manuallyAddedRepositories: [
          { id: 9, name: 'manual', full_name: 'group/manual', private: false },
        ],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };
    mockPatch.mockResolvedValueOnce({ webhookSync: null });

    await renderForm({ platform: 'gitlab', integrationConnected: true });
    expect(container.textContent).toContain(
      'Automatic reviews are active for 2 selected repositories.'
    );
    expect(container.textContent).toContain('2 of 2 repositories selected');

    await act(async () => {
      buttonByText('Deselect All').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(container.querySelector('[data-testid="unsaved-scope-note"]')).not.toBeNull();
    expect(container.textContent).toContain('0 of 2 repositories selected');
    expect(container.textContent).toContain(
      'No accessible repositories are selected. After you save, no merge requests will be reviewed automatically until at least one repository is selected.'
    );

    await act(async () => {
      buttonByText('Save Configuration').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedRepositoryIds: [],
        manuallyAddedRepositories: [],
      })
    );
  });

  it('treats partial repository listings as incomplete coverage instead of empty selection', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [2],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        partial: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github', integrationConnected: true });

    expect(coverageStatus().textContent).toBe('Coverage incomplete');
    expect(coverageStatus().getAttribute('data-variant')).toBe('warning');
    expect(repositoriesHelperText()).toBe(
      'Some repositories could not be loaded. Available repositories are shown below; refresh to confirm full review coverage.'
    );
    const partialAlert = container.querySelector<HTMLElement>(
      '[data-slot="alert"][data-variant="warning"]'
    );
    expect(partialAlert?.querySelector('[data-slot="alert-title"]')?.textContent).toBe(
      'Some repositories could not be loaded'
    );
    expect(partialAlert?.textContent).toContain(
      'Showing the repositories GitHub could access. Refresh to confirm the full list and review coverage.'
    );
    expect(
      Array.from(partialAlert?.querySelectorAll('button') ?? []).some(
        button => button.textContent?.trim() === 'Try again'
      )
    ).toBe(true);
    expect(container.querySelector('#repo-1')).not.toBeNull();
    expect(container.textContent).not.toContain('No repositories selected');
  });

  it('treats repository listing access as connected when the integration status is unavailable', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    expect(coverageStatus().textContent).toBe('Reviews active');
    expect(container.textContent).not.toContain('GitHub integration is not connected');
  });

  it('counts saved GitLab manually added projects in coverage', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
        manuallyAddedRepositories: [
          { id: 9, name: 'manual', full_name: 'group/manual', private: false },
        ],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'gitlab', integrationConnected: true });

    expect(coverageStatus().textContent).toBe('Reviews active');
    expect(container.textContent).toContain(
      'Automatic reviews are active for 2 selected repositories.'
    );
    expect(container.textContent).not.toContain('No repositories selected');
  });

  it('counts legacy decimal-string GitLab manual project ids in coverage', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [],
        manuallyAddedRepositories: [
          { id: '9', name: 'manual', full_name: 'group/manual', private: false },
        ],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'gitlab', integrationConnected: true });

    expect(coverageStatus().textContent).toBe('Reviews active');
    expect(container.textContent).toContain(
      'Automatic reviews are active for 1 selected repository.'
    );
    expect(container.textContent).toContain('1 of 1 repositories selected');
    expect(container.textContent).not.toContain('No repositories selected');
  });

  it('hides GitLab webhook controls while the connection status is disconnected', async () => {
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'gitlab', integrationConnected: false });

    expect(container.textContent).toContain('GitLab integration is not connected');
    expect(container.textContent).not.toContain('Webhook Configuration');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent?.trim() === 'Set up webhooks'
      )
    ).toBe(false);
  });

  it('uses platform-neutral warning copy for an empty GitLab selection', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'gitlab', integrationConnected: true });

    expect(coverageStatus().textContent).toBe('No repositories selected');
    expect(container.textContent).not.toContain('Only selected repositories');
    expect(container.textContent).toContain(
      'No accessible repositories are selected, so no merge requests will be reviewed automatically until at least one repository is selected.'
    );
  });

  it('renders saved coverage without unsaved-scope copy before draft hydration runs', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [1],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        ...repositories,
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
      },
      isLoading: false,
      error: null,
    };

    const { renderToStaticMarkup } = await import('react-dom/server');
    const html = renderToStaticMarkup(
      createElement(ReviewConfigForm, {
        organizationId: 'org-1',
        platform: 'github',
        integrationConnected: true,
      })
    );

    expect(html).toContain('Reviews active');
    expect(html).not.toContain('Unsaved scope changes');
    expect(html).not.toContain('No repositories selected');
  });
});

describe('resolveReviewCoverageState', () => {
  const base = {
    isEnabled: true,
    integrationConnected: true,
    repositoriesIntegrationInstalled: true,
    repositoriesPartial: false,
    repositoriesLoading: false,
    repositoriesError: false,
    localCodeReviewDevelopmentEnabled: false,
    selectionMode: 'all' as const,
    selectedRepositoryIds: [] as number[],
    accessibleRepositoryIds: [1, 2],
  };

  it('applies disconnected > loading > error > partial > off > empty-selection > active precedence', () => {
    expect(
      resolveCoverageState({
        ...base,
        integrationConnected: false,
        repositoriesLoading: true,
        repositoriesError: true,
        isEnabled: false,
      })
    ).toBe('disconnected');
    expect(
      resolveCoverageState({
        ...base,
        integrationConnected: true,
        repositoriesIntegrationInstalled: false,
      })
    ).toBe('disconnected');
    expect(
      resolveCoverageState({
        ...base,
        localCodeReviewDevelopmentEnabled: true,
        integrationConnected: false,
        repositoriesIntegrationInstalled: false,
        repositoriesLoading: true,
        isEnabled: false,
      })
    ).toBe('loading');
    expect(
      resolveCoverageState({
        ...base,
        integrationConnected: undefined,
        repositoriesIntegrationInstalled: undefined,
        repositoriesError: true,
        isEnabled: false,
      })
    ).toBe('error');
    expect(
      resolveCoverageState({
        ...base,
        repositoriesPartial: true,
        repositoriesError: true,
      })
    ).toBe('error');
    expect(
      resolveCoverageState({
        ...base,
        repositoriesPartial: true,
        selectionMode: 'selected',
        selectedRepositoryIds: [],
      })
    ).toBe('partial');
    expect(
      resolveCoverageState({
        ...base,
        repositoriesPartial: true,
        isEnabled: false,
      })
    ).toBe('partial');
    expect(
      resolveCoverageState({
        ...base,
        isEnabled: false,
        selectionMode: 'selected',
      })
    ).toBe('off');
    expect(
      resolveCoverageState({
        ...base,
        selectionMode: 'selected',
        selectedRepositoryIds: [],
      })
    ).toBe('empty-selection');
    expect(
      resolveCoverageState({
        ...base,
        selectionMode: 'selected',
        selectedRepositoryIds: [99],
      })
    ).toBe('empty-selection');
    expect(
      resolveCoverageState({
        ...base,
        selectionMode: 'selected',
        selectedRepositoryIds: [2],
      })
    ).toBe('active');
    expect(resolveCoverageState(base)).toBe('active');
  });
});
