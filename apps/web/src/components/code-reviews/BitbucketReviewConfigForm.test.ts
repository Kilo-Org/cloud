/**
 * The form keeps a `draft` the user edits and a `baseline` loaded from the
 * server. A repository absent from the cached workspace, or a reasoning level
 * the selected model does not offer, is reported to the user and stays in the
 * draft until they act: the form shows saved state, saving and enabling stay
 * unavailable, and the user's own confirmation applies the change.
 *
 * The network boundary (trpc options, react-query hooks, org models) is mocked
 * so these tests only exercise the component's own bookkeeping.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { BitbucketReviewConfigForm as BitbucketReviewConfigFormComponent } from './BitbucketReviewConfigForm';
import type * as RepositoryOverrideCardsModule from './repository-override-cards';

const LISTED_REPOSITORY_ID = '11111111-1111-4111-8111-111111111111';
const UNAVAILABLE_REPOSITORY_ID = '22222222-2222-4222-8222-222222222222';
const DEFAULT_MODEL_SLUG = 'anthropic/claude-sonnet-4';
const ORGANIZATION_ID = 'org-test';

type ConfigPayload = {
  isEnabled: boolean;
  reviewStyle: string;
  focusAreas: string[];
  customInstructions: string | null;
  modelSlug: string;
  thinkingEffort: string | null;
  selectedRepositoryIds: string[];
  excludedBaseBranches?: string[];
  repositoryModelOverrides?: Array<{
    repositoryId: string;
    repoFullName: string;
    modelSlug: string;
    thinkingEffort: string | null;
  }>;
  repositoryExcludedBaseBranches?: Array<{
    repositoryId: string;
    repoFullName: string;
    branches: string[];
  }>;
};

type CachedRepository = { id: string; name: string; fullName: string; private: boolean };

type RepositoryCache = {
  status: 'available' | 'uninitialized' | 'temporarily_unavailable';
  repositories: CachedRepository[];
  syncedAt: string | null;
};

type ReadinessPayload = {
  ready: boolean;
  canManage: boolean;
  connected: boolean;
  integrationId: string | null;
  missingRequiredScopes: string[];
  canTriggerManualReview: boolean;
  repositoryCache: RepositoryCache;
};

type ModelOption = { id: string; name: string; variants: string[] };

const listedRepository: CachedRepository = {
  id: LISTED_REPOSITORY_ID,
  name: 'repo-one',
  fullName: 'fake-workspace/repo-one',
  private: false,
};

const defaultConfig: ConfigPayload = {
  isEnabled: false,
  reviewStyle: 'balanced',
  focusAreas: [],
  customInstructions: null,
  modelSlug: DEFAULT_MODEL_SLUG,
  thinkingEffort: null,
  selectedRepositoryIds: [],
};

const defaultReadiness: ReadinessPayload = {
  ready: true,
  canManage: true,
  connected: true,
  integrationId: 'integration-1',
  missingRequiredScopes: [],
  canTriggerManualReview: false,
  repositoryCache: { status: 'available', repositories: [listedRepository], syncedAt: null },
};

/* ------------------------------------------------------------------ */
/* Query and mutation routing                                          */
/* ------------------------------------------------------------------ */

// `queryOptions` returns a fresh object carrying an explicit route tag, and the
// mocked `useQuery` refuses anything it cannot route, so config and readiness
// can never be swapped silently.
type QueryRoute = 'config' | 'readiness';

type QueryState = { data: unknown; isLoading: boolean; error: Error | null };

const queryStates: Record<QueryRoute, QueryState> = {
  config: { data: defaultConfig, isLoading: false, error: null },
  readiness: { data: defaultReadiness, isLoading: false, error: null },
};

type MockMutationOptions = {
  mutationFn?: (variables: unknown) => Promise<unknown>;
  onSuccess?: (data: unknown) => unknown | Promise<unknown>;
  onError?: (error: unknown) => unknown | Promise<unknown>;
};

const mockSave = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockPatch = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockToggle = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockRefreshRepositories = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockTriggerReview = jest.fn<(variables: unknown) => Promise<unknown>>();
const mockInvalidateQueries = jest.fn<(...args: unknown[]) => Promise<void>>();
const mockToast = { success: jest.fn(), error: jest.fn() };
const mockCheckboxRenders = { count: 0 };
const mockMergeBranchEntriesCalls = { count: 0 };

function routeQuery(options: { __query?: QueryRoute } | undefined): QueryState {
  const route = options?.__query;
  if (!route) throw new Error('useQuery received an unrouted options object');
  return queryStates[route];
}

const mockTrpc = {
  organizations: {
    reviewAgent: {
      getReviewConfig: {
        queryOptions: () => ({ queryKey: ['reviewAgent.getReviewConfig'], __query: 'config' }),
      },
      getBitbucketReadiness: {
        queryOptions: () => ({
          queryKey: ['reviewAgent.getBitbucketReadiness'],
          __query: 'readiness',
        }),
      },
      saveReviewConfig: {
        mutationOptions: (options: MockMutationOptions) => ({ ...options, mutationFn: mockSave }),
      },
      patchReviewConfig: {
        mutationOptions: (options: MockMutationOptions) => ({ ...options, mutationFn: mockPatch }),
      },
      toggleReviewAgent: {
        mutationOptions: (options: MockMutationOptions) => ({ ...options, mutationFn: mockToggle }),
      },
      triggerBitbucketCodeReview: {
        mutationOptions: (options: MockMutationOptions) => ({
          ...options,
          mutationFn: mockTriggerReview,
        }),
      },
    },
    bitbucket: {
      getStatus: { queryKey: () => ['organizations.bitbucket.getStatus'] },
      listCachedRepositories: {
        pathKey: () => ['organizations.bitbucket.listCachedRepositories'],
      },
      refreshRepositories: {
        mutationOptions: (options: MockMutationOptions) => ({
          ...options,
          mutationFn: mockRefreshRepositories,
        }),
      },
    },
    cloudAgentNext: {
      listBitbucketRepositories: { queryKey: () => ['cloudAgentNext.listBitbucketRepositories'] },
    },
  },
  codeReviews: {
    listForOrganization: { pathFilter: () => ({ queryKey: ['codeReviews.listForOrganization'] }) },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __query?: QueryRoute }) => {
    const state = routeQuery(options);
    return {
      data: state.data,
      isLoading: state.isLoading,
      isError: state.error !== null,
      error: state.error,
      refetch: () => Promise.resolve({ data: routeQuery(options).data }),
    };
  },
  useMutation: (options: MockMutationOptions | undefined) => ({
    isPending: false,
    error: null,
    data: undefined,
    mutate: (variables: unknown) => {
      void (async () => {
        try {
          const result = await options?.mutationFn?.(variables);
          await options?.onSuccess?.(result);
        } catch (error) {
          await options?.onError?.(error);
        }
      })();
    },
    mutateAsync: async (variables: unknown) => {
      const result = await options?.mutationFn?.(variables);
      await options?.onSuccess?.(result);
      return result;
    },
  }),
  useQueryClient: () => ({
    invalidateQueries: (...args: unknown[]) => mockInvalidateQueries(...args),
    refetchQueries: () => Promise.resolve(undefined),
  }),
}));

const modelState: {
  modelOptions: ModelOption[];
  isLoadingModels: boolean;
  isCatalogLoaded: boolean;
} = {
  modelOptions: [{ id: DEFAULT_MODEL_SLUG, name: 'Claude Sonnet 4', variants: [] }],
  isLoadingModels: false,
  isCatalogLoaded: true,
};

jest.mock('@/components/cloud-agent/hooks/useOrganizationModels', () => ({
  useOrganizationModels: () => ({
    modelOptions: modelState.modelOptions,
    isLoadingModels: modelState.isLoadingModels,
    isCatalogLoaded: modelState.isCatalogLoaded,
    defaultModel: undefined,
  }),
}));

jest.mock('@/components/code-reviews/CodeReviewComputeNotice', () => ({
  CodeReviewComputeNotice: () => createElement('div', { 'data-testid': 'compute-notice' }),
}));

// The compute picker fetches sandbox offers through its own tRPC query; this
// suite covers the form's draft/baseline bookkeeping, and the picker has its
// own tests.
jest.mock('./CodeReviewComputeField', () => ({
  CodeReviewComputeField: () => createElement('div', { 'data-testid': 'compute-field' }),
}));

jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({
    value,
    models,
    onValueChange,
  }: {
    value: string;
    models: { id: string }[];
    onValueChange: (modelSlug: string) => void;
  }) =>
    createElement(
      'div',
      { 'data-testid': 'model-combobox', 'data-value': value },
      models.map(model =>
        createElement(
          'button',
          {
            key: model.id,
            type: 'button',
            'data-model-id': model.id,
            onClick: () => onValueChange(model.id),
          },
          model.id
        )
      )
    ),
}));

// Radix Select portals its items and opens on pointerdown, neither of which
// linkedom supports. The mock renders every item inline and calls the injected
// `onValueChange` on click, which is the only behaviour the form relies on.
type SelectInjectedProps = { onValueChange?: (value: string) => void };

function withSelectProps(children: React.ReactNode, props: SelectInjectedProps): React.ReactNode {
  return React.Children.map(children, child =>
    React.isValidElement<SelectInjectedProps>(child) ? React.cloneElement(child, props) : child
  );
}

jest.mock('@/components/ui/select', () => ({
  Select: ({
    children,
    value,
    onValueChange,
  }: {
    children: React.ReactNode;
    value: string;
    onValueChange: (value: string) => void;
  }) =>
    createElement(
      'div',
      { 'data-select-value': value },
      withSelectProps(children, { onValueChange })
    ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) =>
    createElement('button', { type: 'button', role: 'combobox' }, children),
  SelectValue: ({ children }: { children: React.ReactNode }) =>
    createElement('span', null, children),
  SelectContent: ({
    children,
    onValueChange,
  }: { children: React.ReactNode } & SelectInjectedProps) =>
    createElement('div', { role: 'listbox' }, withSelectProps(children, { onValueChange })),
  SelectItem: ({
    children,
    value,
    disabled,
    onValueChange,
  }: {
    children: React.ReactNode;
    value: string;
    disabled?: boolean;
  } & SelectInjectedProps) =>
    createElement(
      'button',
      {
        type: 'button',
        role: 'option',
        'data-value': value,
        disabled,
        onClick: () => onValueChange?.(value),
      },
      children
    ),
}));

jest.mock('sonner', () => ({ toast: mockToast }));

jest.mock('./repository-override-cards', () => {
  const actual = jest.requireActual<typeof RepositoryOverrideCardsModule>(
    './repository-override-cards'
  );
  return {
    ...actual,
    mergeRepositoryBranchEntries: (
      ...args: Parameters<typeof actual.mergeRepositoryBranchEntries>
    ) => {
      mockMergeBranchEntriesCalls.count += 1;
      return actual.mergeRepositoryBranchEntries(...args);
    },
  };
});

jest.mock('@/components/ui/checkbox', () => {
  const actual = jest.requireActual('@/components/ui/checkbox') as {
    Checkbox: React.ComponentType<Record<string, unknown>>;
  };
  return {
    Checkbox: (props: Record<string, unknown>) => {
      if (typeof props.id === 'string' && props.id.startsWith('repo-')) {
        mockCheckboxRenders.count += 1;
      }
      return createElement(actual.Checkbox, props);
    },
  };
});

jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: ComponentProps<'a'>) => createElement('a', props),
}));

/* ------------------------------------------------------------------ */
/* DOM + act helpers                                                   */
/* ------------------------------------------------------------------ */

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

type InstalledDom = {
  container: HTMLElement;
  window: typeof globalThis;
  cleanup: () => void;
};

function installDom(): InstalledDom {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: new URL('http://localhost/') }
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  document.oninput = null;

  // linkedom implements no `checked` accessor; @radix-ui/react-switch reads the
  // setter off the input prototype and throws without one.
  const inputPrototype = window.HTMLInputElement.prototype;
  const checkedDescriptor = Object.getOwnPropertyDescriptor(inputPrototype, 'checked');
  Object.defineProperty(inputPrototype, 'checked', {
    configurable: true,
    get(this: HTMLInputElement) {
      return this.hasAttribute('checked');
    },
    set(this: HTMLInputElement, checked: boolean) {
      this.toggleAttribute('checked', checked);
    },
  });

  // @radix-ui/react-use-size constructs a ResizeObserver in a layout effect.
  class InertResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  // React's scheduler looks these up on `window` when it unmounts.
  const requestAnimationFrame = (callback: FrameRequestCallback) =>
    setTimeout(() => callback(0), 0) as unknown as number;
  const cancelAnimationFrame = (handle: number) => clearTimeout(handle);
  window.requestAnimationFrame = requestAnimationFrame;
  window.cancelAnimationFrame = cancelAnimationFrame;

  const globals: Record<string, unknown> = {
    ResizeObserver: InertResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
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
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  return {
    container,
    window,
    cleanup: () => {
      if (checkedDescriptor) {
        Object.defineProperty(inputPrototype, 'checked', checkedDescriptor);
      } else {
        Reflect.deleteProperty(inputPrototype, 'checked');
      }
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

/** Flush effects, timers, and their follow-on state updates. */
async function flush(rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
  }
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('BitbucketReviewConfigForm', () => {
  let dom: InstalledDom;
  let root: Root | undefined;
  let createRoot: typeof createReactRoot;
  let Component: typeof BitbucketReviewConfigFormComponent;

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockCheckboxRenders.count = 0;
    mockMergeBranchEntriesCalls.count = 0;
    modelState.modelOptions = [{ id: DEFAULT_MODEL_SLUG, name: 'Claude Sonnet 4', variants: [] }];
    modelState.isLoadingModels = false;
    modelState.isCatalogLoaded = true;
    dom = installDom();
    // Loaded after the module mocks are registered: @swc/jest does not hoist
    // jest.mock above static imports in this setup.
    ({ createRoot } = await import('react-dom/client'));
    ({ BitbucketReviewConfigForm: Component } = await import('./BitbucketReviewConfigForm'));
  });

  afterEach(async () => {
    try {
      if (root) {
        const mounted = root;
        root = undefined;
        await act(async () => {
          mounted.unmount();
        });
      }
    } finally {
      try {
        dom.cleanup();
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    }
  });

  type RenderOverrides = {
    config?: Partial<ConfigPayload>;
    readiness?: Partial<Omit<ReadinessPayload, 'repositoryCache'>> & {
      repositoryCache?: RepositoryCache;
    };
    modelOptions?: ModelOption[];
  };

  async function render(overrides: RenderOverrides = {}) {
    if (root) {
      const mounted = root;
      root = undefined;
      await act(async () => {
        mounted.unmount();
      });
    }
    const readiness = overrides.readiness ?? {};
    queryStates.config = {
      data: { ...defaultConfig, ...overrides.config },
      isLoading: false,
      error: null,
    };
    queryStates.readiness = {
      data: {
        ...defaultReadiness,
        ...readiness,
        repositoryCache: readiness.repositoryCache ?? defaultReadiness.repositoryCache,
      },
      isLoading: false,
      error: null,
    };
    if (overrides.modelOptions) modelState.modelOptions = overrides.modelOptions;

    root = createRoot(dom.container);
    await act(async () => {
      root?.render(createElement(Component, { organizationId: ORGANIZATION_ID }));
    });
    await flush();
  }

  /** A cache holding both the listed and the unavailable stored repository. */
  const cacheWithEveryStoredRepository: RepositoryCache = {
    status: 'available',
    repositories: [
      listedRepository,
      {
        id: UNAVAILABLE_REPOSITORY_ID,
        name: 'repo-two',
        fullName: 'fake-workspace/repo-two',
        private: false,
      },
    ],
    syncedAt: null,
  };

  function click(element: Element) {
    return act(async () => {
      element.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
  }

  function setInputValue(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    let prototype: object | null = Object.getPrototypeOf(field);
    let setter: ((next: string) => void) | undefined;
    while (prototype && !setter) {
      setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      prototype = Object.getPrototypeOf(prototype);
    }
    if (!setter) throw new Error('Field value setter not found');
    const set = setter;
    return act(async () => {
      set.call(field, value);
      field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  }

  function setTextareaValue(field: HTMLTextAreaElement, value: string) {
    return setInputValue(field, value);
  }

  function installConfigStringifyCounter() {
    const originalStringify = JSON.stringify;
    let count = 0;
    JSON.stringify = ((value: unknown, ...args: unknown[]) => {
      if (
        value !== null &&
        typeof value === 'object' &&
        'reviewStyle' in value &&
        'focusAreas' in value &&
        'repositoryExcludedBaseBranches' in value
      ) {
        count += 1;
      }
      return (originalStringify as (value: unknown, ...args: unknown[]) => string)(value, ...args);
    }) as typeof JSON.stringify;
    return {
      count: () => count,
      restore: () => {
        JSON.stringify = originalStringify;
      },
    };
  }

  function mainForm() {
    const form = dom.container.querySelector('form');
    if (!form) throw new Error('Main form missing');
    return form;
  }

  function saveButton() {
    const button = mainForm().querySelector('button[type="submit"]');
    if (!button) throw new Error('Save button missing');
    return button as HTMLButtonElement;
  }

  function enableSwitch() {
    const element = dom.container.querySelector('#bitbucket-code-reviewer-enabled');
    if (!element) throw new Error('Enable switch missing');
    return element as HTMLButtonElement;
  }

  function statusText() {
    return dom.container.querySelector('[aria-live="polite"]')?.textContent?.trim() ?? '';
  }

  function enableHint() {
    return (
      dom.container.querySelector('#bitbucket-code-reviewer-enable-hint')?.textContent?.trim() ?? ''
    );
  }

  function alertTitles() {
    return Array.from(dom.container.querySelectorAll('[data-slot="alert-title"]')).map(
      title => title.textContent?.trim() ?? ''
    );
  }

  function buttonWithText(text: string) {
    const button = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
      (candidate.textContent ?? '').includes(text)
    );
    if (!button) throw new Error(`Button containing "${text}" missing`);
    return button as HTMLButtonElement;
  }

  function removalButton() {
    return buttonWithText('Remove unavailable repositories');
  }

  function repositoryFooter() {
    const matches = Array.from(dom.container.querySelectorAll('div')).filter(node =>
      /\d+ of \d+ repositories selected/.test(node.textContent ?? '')
    );
    // Ancestors repeat the same text; the deepest match is the footer itself.
    const footer = matches.sort(
      (left, right) => (left.textContent?.length ?? 0) - (right.textContent?.length ?? 0)
    )[0];
    return footer?.textContent?.trim() ?? '';
  }

  function reviewStyleButton(value: string) {
    const button = dom.container.querySelector(`#bitbucket-review-style-${value}`);
    if (!button) throw new Error(`Review style ${value} missing`);
    return button;
  }

  function modelButton(modelSlug: string) {
    const button = dom.container.querySelector(`[data-model-id="${modelSlug}"]`);
    if (!button) throw new Error(`Model ${modelSlug} missing`);
    return button;
  }

  function thinkingEffortOptions() {
    // The form now carries a second Select (the target-branch repository picker), so scope the
    // query to the thinking-effort select: it is the one offering the `__default__` option.
    const thinkingSelect = Array.from(dom.container.querySelectorAll('[data-select-value]')).find(
      node => node.querySelector('[role="option"][data-value="__default__"]') !== null
    );
    if (!thinkingSelect) throw new Error('Thinking effort select missing');
    return Array.from(thinkingSelect.querySelectorAll('[role="option"]')).map(option => ({
      value: option.getAttribute('data-value') ?? '',
      label: option.textContent?.trim() ?? '',
      disabled: (option as HTMLButtonElement).disabled,
    }));
  }

  it('reports a stored repository that left the cache without touching the draft', async () => {
    await render({
      config: { selectedRepositoryIds: [LISTED_REPOSITORY_ID, UNAVAILABLE_REPOSITORY_ID] },
    });

    expect(statusText()).toBe('All changes saved');
    expect(saveButton().disabled).toBe(true);
    expect(alertTitles()).toContain('1 selected repository is no longer available');
    expect(repositoryFooter()).toBe('1 of 1 repositories selected');
  });

  it('keeps the enable switch disabled until the stale selection is removed', async () => {
    await render({
      config: { selectedRepositoryIds: [LISTED_REPOSITORY_ID, UNAVAILABLE_REPOSITORY_ID] },
    });

    expect(enableSwitch().disabled).toBe(true);
    expect(enableHint()).toContain('Remove the selected repositories');

    // The same stored selection with a cache that still lists both repositories
    // is enable-able, which is what the removal action restores.
    await render({
      config: { selectedRepositoryIds: [LISTED_REPOSITORY_ID, UNAVAILABLE_REPOSITORY_ID] },
      readiness: { repositoryCache: cacheWithEveryStoredRepository },
    });

    expect(enableSwitch().disabled).toBe(false);
    expect(alertTitles()).toEqual([]);
  });

  it('applies the removal as a user edit', async () => {
    await render({
      config: { selectedRepositoryIds: [LISTED_REPOSITORY_ID, UNAVAILABLE_REPOSITORY_ID] },
    });

    await click(removalButton());
    await flush();

    expect(statusText()).toBe('Unsaved changes');
    expect(saveButton().disabled).toBe(false);
    expect(alertTitles()).toEqual([]);
    expect(repositoryFooter()).toBe('1 of 1 repositories selected');
  });

  it('does not re-render repository rows for an unrelated edit', async () => {
    await render({
      config: { selectedRepositoryIds: [LISTED_REPOSITORY_ID] },
    });
    expect(mockCheckboxRenders.count).toBeGreaterThan(0);

    mockCheckboxRenders.count = 0;
    await click(reviewStyleButton('strict'));
    await flush();

    expect(mockCheckboxRenders.count).toBe(0);
  });

  it('marks the form dirty for an unrelated edit', async () => {
    await render({
      config: { selectedRepositoryIds: [LISTED_REPOSITORY_ID, UNAVAILABLE_REPOSITORY_ID] },
      readiness: { repositoryCache: cacheWithEveryStoredRepository },
    });
    expect(statusText()).toBe('All changes saved');

    await click(reviewStyleButton('strict'));
    await flush();

    expect(statusText()).toBe('Unsaved changes');
  });

  it('shows a stored reasoning level the model dropped as unavailable', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        thinkingEffort: 'low',
      },
      modelOptions: [{ id: DEFAULT_MODEL_SLUG, name: 'Claude Sonnet 4', variants: ['high'] }],
    });

    expect(statusText()).toBe('All changes saved');
    expect(thinkingEffortOptions()).toEqual([
      { value: '__default__', label: 'Default', disabled: false },
      { value: 'high', label: 'High', disabled: false },
      { value: 'low', label: 'Low (unavailable)', disabled: true },
    ]);

    const defaultOption = dom.container.querySelector('[role="option"][data-value="__default__"]');
    if (!defaultOption) throw new Error('Default option missing');
    await click(defaultOption);
    await flush();

    expect(statusText()).toBe('Unsaved changes');
  });

  it('blocks saving while a stale repository id remains selected', async () => {
    await render({
      config: { selectedRepositoryIds: [LISTED_REPOSITORY_ID, UNAVAILABLE_REPOSITORY_ID] },
    });

    await click(reviewStyleButton('strict'));
    await flush();

    expect(statusText()).toBe('Unsaved changes');
    expect(saveButton().disabled).toBe(true);

    // The form-level submit bypasses the disabled button, as Enter in a field
    // would, so the guard itself must hold.
    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockSave).not.toHaveBeenCalled();
    const removalMessage = Array.from(dom.container.querySelectorAll('p[role="alert"]')).map(
      node => node.textContent ?? ''
    );
    expect(removalMessage).toContain(
      'Remove the selected repositories that are no longer available before saving changes.'
    );
  });

  it('normalizes the reasoning level when the user switches model', async () => {
    const otherModelSlug = 'anthropic/claude-haiku-4';
    const modelOptions = [
      { id: DEFAULT_MODEL_SLUG, name: 'Claude Sonnet 4', variants: ['max', 'high'] },
      { id: otherModelSlug, name: 'Claude Haiku 4', variants: ['low', 'high'] },
    ];
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        thinkingEffort: 'max',
      },
      modelOptions,
    });
    expect(statusText()).toBe('All changes saved');

    // Mirroring the source model keeps the stored reasoning level.
    await click(modelButton(DEFAULT_MODEL_SLUG));
    await flush();
    expect(thinkingEffortOptions().map(option => option.value)).toContain('max');

    // Moving to a model that does not offer it resets the effort, and that
    // user action is what makes the form dirty.
    await click(modelButton(otherModelSlug));
    await flush();

    expect(
      dom.container.querySelector('[data-testid="model-combobox"]')?.getAttribute('data-value')
    ).toBe(otherModelSlug);
    expect(thinkingEffortOptions().map(option => option.value)).toEqual([
      '__default__',
      'low',
      'high',
    ]);
    expect(statusText()).toBe('Unsaved changes');

    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({ modelSlug: otherModelSlug, thinkingEffort: null })
    );
    expect(mockPatch.mock.calls[0]?.[0]).not.toHaveProperty('selectedRepositoryIds');
  });

  it('uses the field-merge patch for a settings-only save and keeps the scope out of it', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        repositoryModelOverrides: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            modelSlug: DEFAULT_MODEL_SLUG,
            thinkingEffort: 'high',
          },
        ],
      },
    });

    await click(reviewStyleButton('strict'));
    await flush();
    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockSave).not.toHaveBeenCalled();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewStyle: 'strict',
        repositoryModelOverrides: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            modelSlug: DEFAULT_MODEL_SLUG,
            thinkingEffort: 'high',
          },
        ],
      })
    );
    expect(mockPatch.mock.calls[0]?.[0]).not.toHaveProperty('selectedRepositoryIds');
    expect(mockPatch.mock.calls[0]?.[0]).not.toHaveProperty('repositorySelectionMode');
  });

  it('saves a renamed repository override under its current name', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        repositoryModelOverrides: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/old-name',
            modelSlug: DEFAULT_MODEL_SLUG,
            thinkingEffort: 'high',
          },
        ],
      },
    });

    await click(reviewStyleButton('strict'));
    await flush();
    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryModelOverrides: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            modelSlug: DEFAULT_MODEL_SLUG,
            thinkingEffort: 'high',
          },
        ],
      })
    );
  });

  it('saves a renamed repository override under its current name in the full save', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID, UNAVAILABLE_REPOSITORY_ID],
        repositoryModelOverrides: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/old-name',
            modelSlug: DEFAULT_MODEL_SLUG,
            thinkingEffort: 'high',
          },
        ],
      },
    });

    await click(removalButton());
    await flush();
    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        repositoryModelOverrides: [
          expect.objectContaining({ repoFullName: 'fake-workspace/repo-one' }),
        ],
      })
    );
  });

  it('keeps every branch when duplicate saved entries name one repository', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        repositoryExcludedBaseBranches: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/old-name',
            branches: ['release'],
          },
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/old-name',
            branches: ['hotfix'],
          },
        ],
      },
    });

    await click(reviewStyleButton('strict'));
    await flush();
    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryExcludedBaseBranches: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            branches: ['release', 'hotfix'],
          },
        ],
      })
    );
  });

  it('clears a saved per-repository setting only when its card is removed', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        repositoryExcludedBaseBranches: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            branches: ['release'],
          },
        ],
      },
    });

    const removeButton = dom.container.querySelector(
      '[aria-label="Remove per-repository settings for fake-workspace/repo-one"]'
    );
    if (!removeButton) throw new Error('Remove card button missing');
    await click(removeButton);
    await flush();

    expect(statusText()).toBe('Unsaved changes');
    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryExcludedBaseBranches: [],
        repositoryModelOverrides: [],
      })
    );
  });

  it('uses the full save when the review scope changes', async () => {
    await render({
      config: { selectedRepositoryIds: [LISTED_REPOSITORY_ID, UNAVAILABLE_REPOSITORY_ID] },
    });

    // Removing the stale repository is a review-scope edit.
    await click(removalButton());
    await flush();

    expect(statusText()).toBe('Unsaved changes');
    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockPatch).not.toHaveBeenCalled();
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
      })
    );
  });

  it('keeps an unavailable reasoning level when the current model is picked again', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        thinkingEffort: 'low',
      },
      modelOptions: [{ id: DEFAULT_MODEL_SLUG, name: 'Claude Sonnet 4', variants: ['high'] }],
    });
    expect(statusText()).toBe('All changes saved');

    await click(modelButton(DEFAULT_MODEL_SLUG));
    await flush();

    expect(statusText()).toBe('All changes saved');
    expect(thinkingEffortOptions()).toEqual([
      { value: '__default__', label: 'Default', disabled: false },
      { value: 'high', label: 'High', disabled: false },
      { value: 'low', label: 'Low (unavailable)', disabled: true },
    ]);
  });

  it('keeps unsaved edits when a toggle refresh returns unchanged configuration', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        repositoryModelOverrides: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            modelSlug: DEFAULT_MODEL_SLUG,
            thinkingEffort: 'high',
          },
        ],
      },
    });

    await click(reviewStyleButton('strict'));
    await flush();
    expect(statusText()).toBe('Unsaved changes');

    // Toggling enabled refetches getReviewConfig, which returns a fresh object
    // whose configuration fields are unchanged; only isEnabled differs.
    queryStates.config = {
      data: {
        ...defaultConfig,
        isEnabled: true,
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        repositoryModelOverrides: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            modelSlug: DEFAULT_MODEL_SLUG,
            thinkingEffort: 'high',
          },
        ],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(createElement(Component, { organizationId: ORGANIZATION_ID }));
    });
    await flush();

    expect(enableSwitch().getAttribute('aria-checked')).toBe('true');
    expect(statusText()).toBe('Unsaved changes');
    expect(saveButton().disabled).toBe(false);

    // A genuine server-side change still replaces the draft and baseline.
    queryStates.config = {
      data: {
        ...defaultConfig,
        isEnabled: true,
        reviewStyle: 'strict',
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(createElement(Component, { organizationId: ORGANIZATION_ID }));
    });
    await flush();

    expect(statusText()).toBe('All changes saved');
  });

  it('resets unsaved edits across organizations with the same config fingerprint', async () => {
    const config = {
      ...defaultConfig,
      selectedRepositoryIds: [LISTED_REPOSITORY_ID],
    };
    await render({ config });

    await click(reviewStyleButton('strict'));
    await flush();
    expect(statusText()).toBe('Unsaved changes');

    // The next organization's cached config has the same stored values as the
    // previous organization's last synced config.
    queryStates.config = {
      data: { ...config },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(createElement(Component, { organizationId: 'org-other' }));
    });
    await flush();

    expect(statusText()).toBe('All changes saved');
    expect(saveButton().disabled).toBe(true);
  });

  it('syncs the server config after a save that normalizes to the stored value', async () => {
    const storedConfig = {
      ...defaultConfig,
      selectedRepositoryIds: [LISTED_REPOSITORY_ID],
      customInstructions: 'Use British spelling.',
    };
    mockPatch.mockImplementationOnce(async () => {
      // The server trims custom instructions, so the stored value is unchanged.
      queryStates.config = {
        data: { ...storedConfig },
        isLoading: false,
        error: null,
      };
      return { ok: true };
    });
    await render({ config: storedConfig });

    const customInstructions = dom.container.querySelector<HTMLTextAreaElement>(
      '#bitbucket-custom-instructions'
    );
    if (!customInstructions) throw new Error('Custom instructions field missing');
    await setTextareaValue(customInstructions, 'Use British spelling.  ');
    await flush();
    expect(statusText()).toBe('Unsaved changes');

    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush(6);

    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({ customInstructions: 'Use British spelling.' })
    );
    expect(statusText()).toBe('All changes saved');
    expect(saveButton().disabled).toBe(true);
    expect(customInstructions.value).toBe('Use British spelling.');
  });

  it('names the removal action when only stale repositories remain selected', async () => {
    await render({
      config: { selectedRepositoryIds: [UNAVAILABLE_REPOSITORY_ID] },
    });

    expect(statusText()).toBe('All changes saved');
    expect(saveButton().disabled).toBe(true);
    expect(alertTitles()).toContain('1 selected repository is no longer available');
    expect(repositoryFooter()).toBe('0 of 1 repositories selected');
    // "Select at least one repository" would be the wrong instruction here:
    // the fix is to remove the stale selection, not to pick a listed one.
    expect(enableHint()).toContain('Remove the selected repositories');
    expect(enableHint()).not.toContain('Select at least one repository');
  });

  it('uses the first matching model override when duplicate repository entries are stored', async () => {
    const otherModelSlug = 'anthropic/claude-haiku-4';
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        repositoryModelOverrides: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            modelSlug: DEFAULT_MODEL_SLUG,
            thinkingEffort: 'high',
          },
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            modelSlug: otherModelSlug,
            thinkingEffort: null,
          },
        ],
      },
      modelOptions: [
        { id: DEFAULT_MODEL_SLUG, name: 'Claude Sonnet 4', variants: ['high'] },
        { id: otherModelSlug, name: 'Claude Haiku 4', variants: [] },
      ],
    });

    const modelSelectors = dom.container.querySelectorAll('[data-testid="model-combobox"]');
    expect(modelSelectors.length).toBe(2);
    expect(modelSelectors[1]?.getAttribute('data-value')).toBe(DEFAULT_MODEL_SLUG);

    await click(reviewStyleButton('strict'));
    await flush();
    await act(async () => {
      mainForm().dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryModelOverrides: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            modelSlug: DEFAULT_MODEL_SLUG,
            thinkingEffort: 'high',
          },
        ],
      })
    );
  });

  it('preserves draft edits when a refetch reorders unchanged configuration lists', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID, UNAVAILABLE_REPOSITORY_ID],
        focusAreas: ['security', 'tests'],
        excludedBaseBranches: ['main', 'release'],
        repositoryExcludedBaseBranches: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            branches: ['release', 'hotfix'],
          },
        ],
      },
      readiness: { repositoryCache: cacheWithEveryStoredRepository },
    });

    await click(reviewStyleButton('strict'));
    await flush();
    expect(statusText()).toBe('Unsaved changes');

    queryStates.config = {
      data: {
        ...defaultConfig,
        selectedRepositoryIds: [UNAVAILABLE_REPOSITORY_ID, LISTED_REPOSITORY_ID],
        focusAreas: ['tests', 'security'],
        excludedBaseBranches: ['release', 'main'],
        repositoryExcludedBaseBranches: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            branches: ['hotfix', 'release'],
          },
        ],
      },
      isLoading: false,
      error: null,
    };
    await act(async () => {
      root?.render(createElement(Component, { organizationId: ORGANIZATION_ID }));
    });
    await flush();

    expect(statusText()).toBe('Unsaved changes');
    expect(saveButton().disabled).toBe(false);
  });

  it('does not reserialize configuration fingerprints for unrelated state updates', async () => {
    await render({
      config: { isEnabled: true, selectedRepositoryIds: [LISTED_REPOSITORY_ID] },
      readiness: { canTriggerManualReview: true },
    });

    const counter = installConfigStringifyCounter();
    try {
      const manualReviewInput = dom.container.querySelector<HTMLInputElement>(
        '#bitbucket-manual-review-url'
      );
      if (!manualReviewInput) throw new Error('Manual review input missing');
      await setInputValue(
        manualReviewInput,
        'https://bitbucket.org/fake-workspace/repo-one/pull-requests/1'
      );
      await flush();

      const startReviewButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Start review')
      );
      expect(startReviewButton?.disabled).toBe(false);
      expect(counter.count()).toBe(0);
      expect(statusText()).toBe('All changes saved');
    } finally {
      counter.restore();
    }
  });

  it('computes the shared branch lookup once per branch edit', async () => {
    await render({
      config: {
        selectedRepositoryIds: [LISTED_REPOSITORY_ID],
        repositoryExcludedBaseBranches: [
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            branches: ['release'],
          },
          {
            repositoryId: LISTED_REPOSITORY_ID,
            repoFullName: 'fake-workspace/repo-one',
            branches: ['hotfix'],
          },
        ],
      },
    });

    mockMergeBranchEntriesCalls.count = 0;
    const removeRelease = dom.container.querySelector('[aria-label="Remove release"]');
    if (!removeRelease) throw new Error('Remove release button missing');
    await click(removeRelease);
    await flush();

    expect(mockMergeBranchEntriesCalls.count).toBe(1);
    expect(dom.container.querySelector('[aria-label="Remove release"]')).toBeNull();
    expect(dom.container.querySelector('[aria-label="Remove hotfix"]')).not.toBeNull();
    expect(statusText()).toBe('Unsaved changes');
  });
});
