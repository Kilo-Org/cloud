import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as AlertModule from '@/components/ui/alert';
import type { ReviewConfigForm as ReviewConfigFormComponent } from './ReviewConfigForm';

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
  onSuccess?: (data: unknown) => unknown;
  onError?: (error: Error) => unknown;
};

const mockPatch = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockToggle = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockReconcile = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockRotate = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockRefetch = jest.fn<() => Promise<unknown>>(() => Promise.resolve(undefined));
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
      isFetching: state.isFetching ?? false,
      isError: Boolean(state.error),
      error: state.error,
      refetch: mockRefetch,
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
  useRefreshRepositories: () => ({ refresh: jest.fn(), isRefreshing: false }),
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
  ModelCombobox: ({ className }: { className?: string }) =>
    createElement('div', { 'data-testid': 'model-combobox', className }),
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
  SelectTrigger: ({ children, ...props }: MockElementProps) =>
    mockElement('div', { ...props, 'data-testid': 'select-trigger' }, children),
  SelectValue: () => null,
  SelectContent: ({ children, ...props }: MockElementProps) => mockElement('div', props, children),
  SelectItem: ({ children, value: _value, ...props }: MockElementProps) =>
    mockElement('div', props, children),
}));
jest.mock('@/components/ui/alert', () => {
  const actual = jest.requireActual<typeof AlertModule>('@/components/ui/alert');
  return {
    ...actual,
    Alert: ({ children, variant, ...props }: MockElementProps) =>
      mockElement('div', { ...props, 'data-slot': 'alert', 'data-variant': variant }, children),
  };
});
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, variant, ...props }: MockElementProps) =>
    mockElement('span', { ...props, 'data-slot': 'badge', 'data-variant': variant }, children),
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

  it('shows a loading state while configuration loads', async () => {
    queryStates.config = { data: undefined, isLoading: true, error: null };

    await renderForm();

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain('Loading review configuration');
    expect(status?.getAttribute('aria-live')).toBe('polite');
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
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent?.trim() === 'Try again'
      )
    ).toBe(false);
  });

  it('renders repository loading and retryable error states', async () => {
    queryStates.repos = { data: undefined, isLoading: true, error: null };
    await renderForm({ platform: 'github' });
    expect(container.textContent).toContain('Loading repositories');
    const loadingStatus = Array.from(container.querySelectorAll('[role="status"]')).find(element =>
      element.textContent?.includes('Loading repositories')
    );
    expect(loadingStatus?.textContent).toContain('Fetching the repositories GitHub can access');
    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Checking connection');
    expect(container.textContent).toContain(
      'Repository list is loading. Review coverage cannot be confirmed yet.'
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
    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Status unavailable');
    expect(container.textContent).toContain(
      'Repository list could not be loaded. Review coverage cannot be confirmed until it loads.'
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
  });

  it('distinguishes disconnected coverage in the Repositories summary', async () => {
    queryStates.config = { data: organizationConfig, isLoading: false, error: null };
    queryStates.repos = {
      data: { integrationInstalled: false, repositories: [], syncedAt: null },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'github' });

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Not connected');
    expect(container.querySelector('[data-slot="badge"]')?.getAttribute('data-variant')).toBe(
      'warning'
    );
    expect(container.textContent).toContain(
      'GitHub is not connected, so no repositories are currently configured for automatic reviews.'
    );
    expect(container.textContent).not.toContain(
      'Every repository the integration can access is reviewed automatically.'
    );
    expect(container.textContent).toContain(
      'GitHub is not connected, so pull requests are not reviewed automatically yet.'
    );
  });

  it('distinguishes off coverage when connected but Code Reviewer is disabled', async () => {
    queryStates.config = {
      data: { ...organizationConfig, isEnabled: false },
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

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Off');
    expect(container.textContent).toContain(
      '1 accessible repository is configured for automatic reviews, but Code Reviewer is off.'
    );
    expect(container.textContent).not.toContain(
      'Every repository the integration can access is reviewed automatically.'
    );
    expect(container.textContent).not.toContain('All 1 accessible repository');
  });

  it('distinguishes active coverage when connected, enabled, and scoped to all repositories', async () => {
    queryStates.config = {
      data: { ...organizationConfig, isEnabled: true },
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

    const badge = container.querySelector('[data-slot="badge"]');
    expect(badge?.textContent).toBe('Active');
    expect(badge?.getAttribute('data-variant')).toBe('new');
    expect(badge?.getAttribute('role')).toBe('status');
    expect(badge?.getAttribute('aria-live')).toBe('polite');
    expect(container.textContent).toContain('1 accessible repository is reviewed automatically.');
  });

  it('warns when selected scope is connected but no repositories are chosen', async () => {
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

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe(
      'No repositories selected'
    );
    const selectionAlerts = Array.from(container.querySelectorAll('[data-slot="alert"]')).filter(
      alert => alert.textContent?.includes('No repositories selected')
    );
    expect(selectionAlerts).toHaveLength(1);
    expect(selectionAlerts[0]?.getAttribute('data-variant')).toBe('warning');
    expect(selectionAlerts[0]?.textContent).toContain('No repositories selected');
    expect(selectionAlerts[0]?.textContent).toContain(
      'Select at least one GitHub repository below to review repositories in the selected scope.'
    );
    expect(container.textContent).toContain(
      'No repositories are selected, so nothing is reviewed yet.'
    );
  });

  it('uses an early disconnected hint to show accurate coverage while repositories load', async () => {
    queryStates.config = { data: organizationConfig, isLoading: false, error: null };
    queryStates.repos = { data: undefined, isLoading: true, error: null };

    await renderForm({
      platform: 'github',
      integrationConnectionHint: 'disconnected',
    });

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Not connected');
    expect(container.querySelector('[data-slot="badge"]')?.getAttribute('data-variant')).toBe(
      'warning'
    );
    expect(container.textContent).toContain('GitHub integration is not connected');
    expect(container.textContent).not.toContain('Loading repositories');
    expect(container.textContent).not.toContain(
      'Every repository the integration can access is reviewed automatically.'
    );
  });

  it('keeps the loading state when the connection hint says connected but repositories still load', async () => {
    queryStates.config = { data: organizationConfig, isLoading: false, error: null };
    queryStates.repos = { data: undefined, isLoading: true, error: null };

    await renderForm({
      platform: 'github',
      integrationConnectionHint: 'connected',
    });

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Checking connection');
    expect(container.textContent).toContain('Loading repositories');
    expect(container.textContent).not.toContain('GitHub integration is not connected');
  });

  it('keeps the disconnected hint authoritative after cached repositories resolve', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        selectedRepositoryIds: [1],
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

    await renderForm({ platform: 'gitlab', integrationConnectionHint: 'disconnected' });

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Not connected');
    expect(container.textContent).toContain('GitLab integration is not connected');
    expect(container.textContent).not.toContain('reviewed automatically.');
  });

  it('does not count stored repository ids that are no longer accessible', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [999],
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

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe(
      'No repositories selected'
    );
    expect(container.textContent).toContain(
      'No repositories are selected, so nothing is reviewed yet.'
    );
    expect(container.textContent).not.toContain('1 selected repository is reviewed automatically');
  });

  it('counts runtime-active legacy manually added repositories in selected coverage', async () => {
    queryStates.config = {
      data: {
        ...organizationConfig,
        isEnabled: true,
        selectedRepositoryIds: [7],
        manuallyAddedRepositories: [
          { id: 7, name: 'legacy', full_name: 'acme/legacy', private: false },
        ],
      },
      isLoading: false,
      error: null,
    };
    queryStates.repos = {
      data: { integrationInstalled: true, repositories: [], syncedAt: null },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'gitlab' });

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Active');
    expect(container.textContent).toContain('1 selected repository is reviewed automatically.');
    expect(container.textContent).not.toContain('No repositories are accessible');
  });

  it('reports no accessible repositories when selected scope has an empty repository list', async () => {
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
      data: { integrationInstalled: true, repositories: [], syncedAt: null },
      isLoading: false,
      error: null,
    };

    await renderForm({ platform: 'gitlab' });

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('No repositories');
    expect(container.textContent).toContain(
      'No repositories are accessible to the GitLab integration, so nothing is reviewed yet.'
    );
    expect(container.textContent).not.toContain('No repositories selected');
    expect(container.textContent).not.toContain(
      'Select at least one GitLab repository below to review repositories in the selected scope.'
    );
  });

  it('keeps saved active coverage while an unsaved draft deselects every repository', async () => {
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
    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Active');

    await act(async () => {
      buttonByText('Deselect All').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Active');
    expect(container.textContent).toContain(
      '1 selected repository is reviewed automatically. Turn off a repository to stop automatic reviews for it. Its per-repository settings stay below. Save your unsaved scope changes to apply them.'
    );
    expect(container.textContent).not.toContain(
      'No repositories are selected, so nothing is reviewed yet.'
    );
    expect(container.textContent).toContain(
      'Select at least one GitHub repository below to review repositories in the selected scope.'
    );
  });

  it('does not claim unsaved draft selections are already reviewed', async () => {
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

    await act(async () => {
      buttonByText('Select All').dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe('Active');
    expect(container.textContent).toContain(
      '1 selected repository is reviewed automatically. Turn off a repository to stop automatic reviews for it. Its per-repository settings stay below. Save your unsaved scope changes to apply them.'
    );
    expect(container.textContent).not.toContain(
      '2 selected repositories are reviewed automatically'
    );
  });
});
