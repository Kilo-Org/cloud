import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReviewConfigForm as ReviewConfigFormComponent } from './ReviewConfigForm';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryRoute = 'config' | 'repos' | 'compute';

type QueryState = { data: unknown; isLoading: boolean; error: Error | null };

type MockMutationOptions = {
  mutationFn?: (variables: unknown) => Promise<unknown>;
  onSuccess?: (data: unknown) => unknown;
  onError?: (error: Error) => unknown;
};

const mockPatch = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockToggle = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockReconcile = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockRotate = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockRefresh = jest.fn();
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
  useQuery: (options: { __query?: QueryRoute }) => {
    const state = routeQuery(options);
    return {
      data: state.data,
      isLoading: state.isLoading,
      error: state.error,
      refetch: () => Promise.resolve({ data: state.data }),
    };
  },
  useMutation: (options: MockMutationOptions | undefined) => ({
    isPending: false,
    error: null,
    data: undefined,
    mutate: (variables: unknown) => {
      void Promise.resolve()
        .then(() => options?.mutationFn?.(variables))
        .then(
          data => options?.onSuccess?.(data),
          error => options?.onError?.(error as Error)
        );
    },
    mutateAsync: (variables: unknown) =>
      Promise.resolve()
        .then(() => options?.mutationFn?.(variables))
        .then(
          async data => {
            await options?.onSuccess?.(data);
            return data;
          },
          error => {
            options?.onError?.(error as Error);
            throw error;
          }
        ),
  }),
  useQueryClient: () => ({
    invalidateQueries: () => Promise.resolve(),
    setQueryData: () => undefined,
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
  useRefreshRepositories: () => ({ refresh: mockRefresh, isRefreshing: false }),
}));

jest.mock('@/components/cloud-agent/hooks/useOrganizationModels', () => ({
  useOrganizationModels: () => ({
    modelOptions: [{ id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', variants: [] }],
    isLoadingModels: false,
  }),
}));

jest.mock('./CodeReviewActionRequiredAlert', () => ({ CodeReviewActionRequiredAlert: () => null }));
jest.mock('./CodeReviewComputeNotice', () => ({
  CodeReviewComputeNotice: () => createElement('div', { 'data-testid': 'compute-notice' }),
}));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: () => createElement('div', { 'data-testid': 'model-combobox' }),
}));
jest.mock('./ReviewMdConversionDialog', () => ({ ReviewMdConversionDialog: () => null }));
jest.mock('./CouncilSpecialistPicker', () => ({ CouncilSpecialistPicker: () => null }));
jest.mock('./RepositoryOverrideCards', () => ({ RepositoryOverrideSection: () => null }));
jest.mock('./BranchExclusions', () => ({ GlobalSkipBranchesEditor: () => null }));

type MockElementProps = Record<string, unknown> & { children?: React.ReactNode };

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
  Button: ({ children, variant: _variant, size: _size, ...props }: MockElementProps) =>
    mockElement('button', { type: 'button', ...props }, children),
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
  Switch: ({ checked, onCheckedChange: _onCheckedChange, ...props }: Record<string, unknown>) =>
    mockElement('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': Boolean(checked),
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
  SelectTrigger: ({ children, ...props }: MockElementProps) => mockElement('div', props, children),
  SelectValue: () => null,
  SelectContent: ({ children, ...props }: MockElementProps) => mockElement('div', props, children),
  SelectItem: ({ children, value: _value, ...props }: MockElementProps) =>
    mockElement('div', props, children),
}));
jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children, variant, ...props }: MockElementProps) =>
    mockElement('div', { ...props, 'data-variant': variant }, children),
  AlertTitle: ({ children, ...props }: MockElementProps) => mockElement('strong', props, children),
  AlertDescription: ({ children, ...props }: MockElementProps) =>
    mockElement('div', props, children),
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, variant, ...props }: MockElementProps) =>
    mockElement('span', { ...props, 'data-variant': variant }, children),
}));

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

beforeAll(async () => {
  const dom = installDom();
  try {
    ({ ReviewConfigForm } = await import('./ReviewConfigForm'));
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

  function buttonByText(text: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      element => element.textContent?.trim() === text
    );
    if (!button) throw new Error(`Button not found: ${text}`);
    return button;
  }

  function hasDisabledFieldsetAncestor(element: Element | null): boolean {
    for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
      if (node.tagName.toLowerCase() === 'fieldset' && node.hasAttribute('disabled')) return true;
    }
    return false;
  }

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

  it('distinguishes a disconnected integration from configured all-repositories scope', async () => {
    queryStates.config = {
      data: { ...organizationConfig, isEnabled: true, repositorySelectionMode: 'all' },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: { integrationInstalled: false, repositories: [], syncedAt: null },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    const status = container.querySelector('[data-testid="review-coverage-status"]');
    expect(status?.textContent).toContain('Not connected');
    expect(status?.textContent).not.toContain('Active');
    expect(container.textContent).not.toContain('reviewed automatically');
    const integrationLink = container.querySelector<HTMLAnchorElement>(
      'a[href="/organizations/org-1/integrations/github"]'
    );
    expect(integrationLink?.textContent).toContain('Open GitHub integrations');
  });

  it('keeps configuration editable and describes configured scope when connected but disabled', async () => {
    queryStates.config = {
      data: { ...organizationConfig, isEnabled: false, repositorySelectionMode: 'all' },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
        syncedAt: null,
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    const status = container.querySelector('[data-testid="review-coverage-status"]');
    expect(status?.textContent).toContain('Off');
    expect(status?.textContent).toContain('Configured scope: all 1 accessible repositories');
    expect(container.textContent).not.toContain('reviewed automatically');
    expect(buttonByText('Save Configuration').disabled).toBe(false);
    const radioButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
    );
    expect(radioButtons.length).toBeGreaterThan(0);
    expect(radioButtons.every(radio => !radio.disabled)).toBe(true);
  });

  it('reports active coverage with accessible count and accessible refresh control', async () => {
    queryStates.config = {
      data: { ...organizationConfig, isEnabled: true, repositorySelectionMode: 'all' },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: {
        integrationInstalled: true,
        repositories: [
          { id: 1, name: 'repo', fullName: 'acme/repo', private: false },
          { id: 2, name: 'other', fullName: 'acme/other', private: false },
        ],
        syncedAt: null,
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    const status = container.querySelector('[data-testid="review-coverage-status"]');
    expect(status?.textContent).toContain('Active');
    expect(status?.textContent).toContain(
      'Automatic reviews cover all accessible repositories (2).'
    );
    const refreshButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh GitHub repositories"]'
    );
    expect(refreshButton).not.toBeNull();
    expect(refreshButton?.className).toContain('min-h-11');
    expect(refreshButton?.className).toContain('min-w-11');
  });

  it('reports zero coverage when selected scope has no repositories chosen', async () => {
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
        integrationInstalled: true,
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
        syncedAt: null,
      },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    const status = container.querySelector('[data-testid="review-coverage-status"]');
    expect(status?.textContent).toContain('No repositories selected');
    expect(status?.textContent).toContain(
      'Zero repositories are currently covered for automatic reviews'
    );
  });

  it('shows loading and error repository states with an inline retry action', async () => {
    queryStates.repos = { data: undefined, isLoading: true, error: null };
    await renderForm({ platform: 'github' });
    expect(container.textContent).toContain('Loading repositories');
    expect(
      container.querySelector('[data-testid="review-coverage-status"]')?.textContent
    ).toContain('Loading');

    act(() => root?.unmount());
    cleanup?.();
    queryStates.repos = { data: undefined, isLoading: false, error: new Error('boom') };
    await renderForm({ platform: 'github' });

    const retryButton = buttonByText('Retry');
    expect(retryButton.disabled).toBe(false);
    await act(async () => {
      retryButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(
      Array.from(container.querySelectorAll('[data-variant="destructive"]')).some(element =>
        element.textContent?.includes('Could not load repositories')
      )
    ).toBe(true);
  });

  it('shows an empty repositories warning alert when no accessible repositories exist', async () => {
    queryStates.config = {
      data: { ...organizationConfig, isEnabled: true, repositorySelectionMode: 'all' },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: { integrationInstalled: true, repositories: [], syncedAt: null },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    const status = container.querySelector('[data-testid="review-coverage-status"]');
    expect(status?.textContent).toContain('No repositories');
    expect(container.textContent).toContain('No accessible repositories');
  });

  it('omits the integrations link for disconnected repositories when settings are read-only', async () => {
    queryStates.repos = {
      data: { integrationInstalled: false, repositories: [], syncedAt: null },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github', canManage: false });

    const status = container.querySelector('[data-testid="review-coverage-status"]');
    expect(status?.textContent).toContain('Not connected');
    expect(
      container.querySelector('a[href="/organizations/org-1/integrations/github"]')
    ).toBeNull();
  });
});
