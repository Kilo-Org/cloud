import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import type * as ModelAccessModule from '@kilocode/app-shared/organizations/model-access';
import { OrganizationGroupModelAccessPolicySchema } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.schema';
import type * as InferenceProviderIdModule from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { OrganizationGroupModelAccessPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import React, { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as ModelsTabModule from './ModelsTab';
import type { ModelsTab as ModelsTabComponent } from './ModelsTab';
import type { ProvidersTab as ProvidersTabComponent } from './ProvidersTab';
import type { ModelAccessPolicyEditor as ModelAccessPolicyEditorComponent } from '../groups/policies/model-access/ModelAccessPolicyEditor';
import { buildProviderRows } from './providerRows';
import { NO_POLICY_FILTERS } from './policyFilters';
import type { ModelRow, ProviderRow } from './providersAndModels.types';
import type * as PolicyFiltersModule from './policyFilters';

jest.mock('./policyFilters', () => {
  const actual = jest.requireActual<typeof PolicyFiltersModule>('./policyFilters');
  return {
    ...actual,
    filterModelRows: jest.fn(actual.filterModelRows),
  };
});
jest.mock('@kilocode/app-shared/organizations/model-access', () => {
  const actual = jest.requireActual<typeof ModelAccessModule>(
    '@kilocode/app-shared/organizations/model-access'
  );
  return {
    ...actual,
    normalizeModelId: jest.fn((modelId: string) => actual.normalizeModelId(modelId)),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id', () => {
  const actual = jest.requireActual<typeof InferenceProviderIdModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id'
  );
  return {
    ...actual,
    normalizeInferenceProviderId: jest.fn((providerId: string) =>
      actual.normalizeInferenceProviderId(providerId)
    ),
  };
});
jest.mock('@/components/organizations/LockableContainer', () => ({
  LockableContainer: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/popover', () => ({
  Popover: ({ children }: { children: React.ReactNode }) => children,
  PopoverContent: ({ children }: { children: React.ReactNode }) => children,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/select', () => {
  const { createContext, createElement, useContext } = jest.requireActual<typeof React>('react');
  const Change = createContext<(value: string) => void>(() => undefined);
  return {
    Select: (props: { children: React.ReactNode; onValueChange: (value: string) => void }) =>
      createElement(Change.Provider, { value: props.onValueChange }, props.children),
    SelectContent: ({ children }: { children: React.ReactNode }) => children,
    SelectGroup: ({ children }: { children: React.ReactNode }) => children,
    SelectLabel: () => null,
    SelectItem: function SelectItem(props: { children: React.ReactNode; value: string }) {
      const change = useContext(Change);
      return createElement('button', { onClick: () => change(props.value) }, props.children);
    },
    SelectTrigger: ({ children }: { children: React.ReactNode }) => children,
    SelectValue: () => null,
  };
});
jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => children,
  TabsContent: ({ children }: { children: React.ReactNode }) => children,
  TabsList: ({ children }: { children: React.ReactNode }) => children,
  TabsTrigger: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@tanstack/react-query', () => {
  const cache = new Map<string, { deps: readonly unknown[]; result: unknown }>();
  return {
    useQuery: ({ query }: { query: string }) => {
      const deps =
        query === 'preferred'
          ? [mockPreferredModels]
          : query === 'editor'
            ? [mockCatalogError, mockProviders]
            : query === 'byokRules'
              ? [mockByokRules]
              : [];
      const cached = cache.get(query);
      if (
        cached &&
        cached.deps.length === deps.length &&
        cached.deps.every((dep, index) => Object.is(dep, deps[index]))
      ) {
        return cached.result;
      }
      const result = {
        isLoading: false,
        isFetching: false,
        isError: query === 'editor' && mockCatalogError !== null,
        error: query === 'editor' ? mockCatalogError : null,
        refetch: mockRefetch,
        data: {
          preferred: mockPreferredModels,
          editor: mockCatalogError
            ? undefined
            : { policyType: 'model_access', catalog: { providers: mockProviders } },
          gateway: { available: true },
          byokRules: mockByokRules && { rules: mockByokRules },
        }[query],
      };
      cache.set(query, { deps, result });
      return result;
    },
  };
});

const defaultProviders = [
  {
    slug: 'shown-provider',
    displayName: 'Shown provider',
    dataPolicy: { noTraining: true, zdr: true },
    models: [{ slug: 'vendor/shown-model', name: 'Shown model', endpoint: {} }],
  },
];
/** `defaultProviders` as the server sends them to the group policy editor. */
const storedProviders = [
  { ...defaultProviders[0], dataPolicy: { training: false, retainsPrompts: false } },
];
let mockProviders = storedProviders;
let mockByokRules: unknown[] | undefined = [];
let mockPreferredModels: string[] = [];
let mockCatalogError: Error | null = null;
const mockRefetch = jest.fn();
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    models: { preferred: { queryOptions: () => ({ query: 'preferred' }) } },
    organizations: {
      groups: { getPolicyEditorData: { queryOptions: () => ({ query: 'editor' }) } },
      settings: {
        getGatewaySettings: { queryOptions: () => ({ query: 'gateway' }) },
        getKiloByokOnlyProviderRules: { queryOptions: () => ({ query: 'byokRules' }) },
      },
    },
  }),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

let animationFrameQueue = new Map<number, (time: number) => void>();
let nextAnimationFrameId = 1;
const requestAnimationFrameStub = jest.fn((callback: (time: number) => void) => {
  const frame = nextAnimationFrameId;
  nextAnimationFrameId += 1;
  animationFrameQueue.set(frame, callback);
  return frame;
});
const cancelAnimationFrameStub = jest.fn((frame: number) => {
  animationFrameQueue.delete(frame);
});

function flushAnimationFrames() {
  const pending = Array.from(animationFrameQueue.entries()).sort(([left], [right]) => left - right);
  animationFrameQueue.clear();
  for (const [, callback] of pending) callback(0);
}

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  animationFrameQueue = new Map();
  nextAnimationFrameId = 1;
  requestAnimationFrameStub.mockClear();
  cancelAnimationFrameStub.mockClear();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    React,
    window,
    document,
    HTMLElement: (window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    HTMLInputElement: (window as { HTMLInputElement: typeof HTMLInputElement }).HTMLInputElement,
    Element: (window as { Element: typeof Element }).Element,
    Node: (window as { Node: typeof Node }).Node,
    Event: (window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: requestAnimationFrameStub,
    cancelAnimationFrame: cancelAnimationFrameStub,
  });
  const container = document.getElementById('root');
  document.oninput = null;
  if (!container) throw new Error('React root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, key) => (globals[key] = value)),
  };
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const result = Array.from(container.querySelectorAll('button')).find(
    item => item.textContent?.trim() === text
  );
  if (!result) throw new Error(`Button not found: ${text}`);
  return result;
}

/** Gives the list the layout linkedom lacks: its sticky header stays at the viewport top. */
function scrollableList(container: HTMLElement) {
  const list = container.querySelector('table')?.parentElement;
  const header = list?.querySelector('thead');
  if (!list || !header) throw new Error('List missing');
  let scrollTop = 0;
  const scrollIntoView = jest.fn(() => {
    scrollTop = 0;
  });
  const getBoundingClientRect = jest.fn(() => ({ top: -scrollTop }));
  Object.defineProperties(list, {
    getBoundingClientRect: { value: getBoundingClientRect },
    scrollIntoView: { value: scrollIntoView },
  });
  Object.defineProperty(header, 'getBoundingClientRect', {
    value: () => ({ top: Math.max(0, -scrollTop) }),
  });
  return {
    scrollIntoView,
    getBoundingClientRect,
    moveTo(value: number) {
      scrollTop = value;
    },
    scrollTo(value: number) {
      scrollTop = value;
      act(() => {
        window.dispatchEvent(new Event('scroll'));
        flushAnimationFrames();
      });
    },
  };
}

function click(element: HTMLElement) {
  act(() => {
    element.dispatchEvent(new Event('click', { bubbles: true }));
  });
}

const modelRows: ModelRow[] = [
  {
    modelId: 'vendor/enable',
    modelName: 'Enable model',
    providerSlugs: ['one'],
    preferredIndex: undefined,
  },
  {
    modelId: 'vendor/enabled',
    modelName: 'Enabled model',
    providerSlugs: ['one'],
    preferredIndex: undefined,
  },
];

const providerRows: ProviderRow[] = [
  {
    providerSlug: 'enable',
    providerDisplayName: 'Enable provider',
    modelCount: 1,
    noTraining: true,
    zdr: true,
  },
  {
    providerSlug: 'enabled',
    providerDisplayName: 'Enabled provider',
    modelCount: 1,
    noTraining: true,
    zdr: true,
  },
];

let ModelsTab!: typeof ModelsTabComponent;
let ProvidersTab!: typeof ProvidersTabComponent;
let ModelAccessPolicyEditor!: typeof ModelAccessPolicyEditorComponent;
let modelsTabModule!: typeof ModelsTabModule;

beforeAll(async () => {
  modelsTabModule = await import('./ModelsTab');
  ({ ModelsTab } = modelsTabModule);
  ({ ProvidersTab } = await import('./ProvidersTab'));
  ({ ModelAccessPolicyEditor } =
    await import('../groups/policies/model-access/ModelAccessPolicyEditor'));
});

describe('providers and models tabs', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    mockProviders = storedProviders;
    mockByokRules = [];
    mockPreferredModels = [];
    mockCatalogError = null;
    mockRefetch.mockClear();
  });

  function mount(node: React.ReactNode) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    act(() => root?.render(node));
    return dom.container;
  }

  function modelProps(overrides: Partial<React.ComponentProps<typeof ModelsTab>> = {}) {
    return {
      isLoading: false,
      canEdit: true,
      search: '',
      enabledOnly: false,
      onSearchChange: jest.fn(),
      onEnabledOnlyChange: jest.fn(),
      allowedModelIds: new Set(['vendor/enabled', 'vendor/hidden']),
      enabledProviderSlugs: new Set<string>(),
      filteredModelRows: modelRows,
      onToggleModelAllowed: jest.fn(),
      onSetModelsAllowed: jest.fn(),
      onOpenModelDetails: jest.fn(),
      showDetails: false,
      newModelsDisabledByDefault: false,
      ...overrides,
    };
  }

  function providerProps(overrides: Partial<React.ComponentProps<typeof ProvidersTab>> = {}) {
    return {
      isLoading: false,
      canEdit: true,
      search: '',
      enabledOnly: false,
      filters: NO_POLICY_FILTERS,
      providerHeadquartersFilter: [],
      providerHeadquartersOptions: [],
      filteredProviderRows: providerRows,
      enabledProviderSlugs: new Set(['enabled', 'hidden']),
      enabledModelCountByProviderSlug: new Map<string, number>(),
      onSearchChange: jest.fn(),
      onEnabledOnlyChange: jest.fn(),
      onFiltersChange: jest.fn(),
      onProviderHeadquartersFilterChange: jest.fn(),
      onToggleProviderEnabled: jest.fn(),
      onSetProvidersEnabled: jest.fn(),
      onOpenProviderDetails: jest.fn(),
      showDetails: false,
      ...overrides,
    };
  }

  it('keeps decorative flags out of filter values and non-country labels', () => {
    const props = providerProps({ providerHeadquartersOptions: ['CN', 'Global', 'Unknown'] });
    const container = mount(createElement(ProvidersTab, props));
    const labels = Array.from(container.querySelectorAll('label'));
    const china = labels.find(label => label.textContent === '🇨🇳 China');
    if (!china) throw new Error('China filter missing');
    expect(china.querySelector('[aria-hidden="true"]')?.textContent).toBe('🇨🇳');
    expect(labels.map(label => label.textContent)).toEqual(
      expect.arrayContaining(['Global', 'Unknown'])
    );
    const checkbox = china.querySelector('input');
    if (!checkbox) throw new Error('China checkbox missing');
    // linkedom does not toggle a clicked checkbox.
    checkbox.setAttribute('checked', '');
    click(checkbox);
    expect(props.onProviderHeadquartersFilterChange).toHaveBeenCalledWith(['CN']);
  });

  const headers = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('th')).map(item => item.textContent);

  it('labels each model checkbox and warns when no enabled provider offers it', () => {
    const container = mount(
      createElement(
        ModelsTab,
        modelProps({
          showDetails: true,
          showOpenRouterRequired: true,
          enabledProviderSlugs: new Set(['one']),
          allowedModelIds: new Set(['vendor/enable', 'vendor/enabled']),
          filteredModelRows: [modelRows[0], { ...modelRows[1], providerSlugs: ['disabled'] }],
          routePolicyByModelId: new Map([
            [
              'vendor/enable',
              {
                noTraining: true,
                zdr: false,
                safetyRetention: true,
                openRouterRequired: true,
                byokRequired: false,
                hasUnrestrictedRoute: true,
                inferenceRegions: [],
              },
            ],
          ]),
        })
      )
    );
    expect(headers(container)).toEqual([
      'Allowed',
      'Model',
      'No training',
      'ZDR',
      'Providers',
      'Enabled',
      'Details',
    ]);
    const rows = Array.from(container.querySelectorAll('tbody tr'));
    for (const row of rows) {
      expect(row.querySelector('label')?.getAttribute('for')).toBe(
        row.querySelector('input')?.getAttribute('id')
      );
    }
    const privacy = (row: Element) =>
      Array.from(row.querySelectorAll('td'))
        .slice(2, 4)
        .map(cell => cell.textContent);
    expect(privacy(rows[0])).toEqual(['Reported', 'Not guaranteed—']);
    expect(privacy(rows[1])).toEqual(['Not guaranteed—', 'Not guaranteed—']);
    expect(rows[0].querySelector('[aria-label="OpenRouter required"]')).not.toBeNull();
    expect(rows[1].querySelector('[aria-label="OpenRouter required"]')).toBeNull();
    expect(rows[0].textContent).not.toContain('no enabled provider offers this model');
    expect(rows[1].textContent).toContain('no enabled provider offers this model');
  });

  it('clears every provider filter, and offers it only while one is active', () => {
    const props = providerProps({ providerHeadquartersFilter: ['CN'] });
    const container = mount(createElement(ProvidersTab, props));
    click(button(container, 'Clear filters'));
    expect(props.onFiltersChange).toHaveBeenCalledWith(NO_POLICY_FILTERS);
    expect(props.onProviderHeadquartersFilterChange).toHaveBeenCalledWith([]);
    act(() => root?.render(createElement(ProvidersTab, providerProps())));
    expect(container.textContent).not.toContain('Clear filters');
  });

  it('shows the OpenRouter requirement in the group policy provider list', () => {
    const model = defaultProviders[0].models[0];
    mockProviders = [
      {
        ...storedProviders[0],
        models: [{ ...model, endpoint: { openrouter_required: true } }],
      },
    ];
    const container = mount(
      createElement(ModelAccessPolicyEditor, {
        organizationId: 'organization',
        target: 'group',
        policy: {
          type: 'model_access',
          data: { mode: 'selected', model_allow_list: [], provider_allow_list: [] },
        },
        onSave: jest.fn(),
        onCancel: jest.fn(),
      })
    );
    expect(
      container.querySelectorAll('[aria-label="Providers"] [aria-label="OpenRouter required"]')
    ).toHaveLength(1);
    expect(
      container.querySelector('[aria-label="Models"] [aria-label="OpenRouter required"]')
    ).toBeNull();
  });

  it('shows a decorative family icon, or a placeholder of the same size, before model names', () => {
    const container = mount(
      createElement(
        ModelsTab,
        modelProps({
          filteredModelRows: [
            { ...modelRows[0], modelId: '~moonshotai/kimi-pro-latest' },
            { ...modelRows[1], modelId: 'vendor/unknown' },
          ],
        })
      )
    );
    const icons = Array.from(container.querySelectorAll('tbody label > :first-child'));
    expect(icons.map(icon => icon.getAttribute('data-model-family'))).toEqual(['kimi', null]);
    for (const icon of icons) {
      expect(icon.getAttribute('aria-hidden')).toBe('true');
      expect(icon.className).toContain('size-5');
    }
  });

  it('matches catalog provider slugs by their canonical form in group policies', () => {
    mockProviders = [{ ...storedProviders[0], slug: 'Shown-Provider' }];
    mockByokRules = [{ includes: ['vendor/'], providers: ['shown-provider'] }];
    const onSave = jest.fn();
    const container = mount(
      createElement(ModelAccessPolicyEditor, {
        organizationId: 'organization',
        target: 'group',
        policy: {
          type: 'model_access',
          data: { mode: 'selected', model_allow_list: [], provider_allow_list: ['shown-provider'] },
        },
        onSave,
        onCancel: jest.fn(),
      })
    );
    const row = container.querySelector('[aria-label="Providers"] tbody tr');
    expect(row?.querySelector('[aria-label="BYOK required"]')).not.toBeNull();
    // The granted provider covers its one model, which is not selected itself.
    expect(row?.querySelector('td:last-child')?.textContent).toBe('1');
    click(button(container, 'Disable all shown (1)'));
    click(button(container, 'Apply'));
    expect(onSave).toHaveBeenCalledWith({
      type: 'model_access',
      data: { mode: 'selected', model_allow_list: [], provider_allow_list: [] },
    });
  });

  it('reports no protections for routers that pick a provider per request', () => {
    const [row] = buildProviderRows([
      { ...defaultProviders[0], slug: 'virtual', displayName: 'Virtual' },
    ] as never);
    expect(row).toMatchObject({ noTraining: false, zdr: false, safetyRetention: false });
  });

  it('limits provider protections to enabled models when they are given', () => {
    const model = defaultProviders[0].models[0];
    const providers = [
      {
        ...defaultProviders[0],
        models: [
          model,
          {
            ...model,
            slug: 'vendor/contributor:free',
            endpoint: { data_policy: { noTraining: false, zdr: false } },
          },
        ],
      },
    ] as never;
    const policy = (enabled?: string[]) => {
      const [row] = buildProviderRows(providers, undefined, undefined, enabled && new Set(enabled));
      return [row.noTraining, row.zdr, row.modelCount];
    };
    expect(policy()).toEqual([false, false, 2]);
    expect(policy(['vendor/shown-model'])).toEqual([true, true, 2]);
    expect(policy(['vendor/shown-model', 'vendor/contributor'])).toEqual([false, false, 2]);
    // Nothing enabled is not a protection.
    expect(policy([])).toEqual([false, false, 2]);
  });

  it('offers the OpenRouter requirement filter only where the requirement is shown', () => {
    const props = modelProps({
      filters: NO_POLICY_FILTERS,
      onFiltersChange: jest.fn(),
      showOpenRouterRequired: true,
    });
    const container = mount(createElement(ModelsTab, props));
    click(button(container, 'OpenRouter'));
    expect(props.onFiltersChange).toHaveBeenCalledWith({
      ...NO_POLICY_FILTERS,
      requirement: 'openrouter',
    });
    act(() => root?.render(createElement(ModelsTab, { ...props, showOpenRouterRequired: false })));
    expect(() => button(container, 'OpenRouter')).toThrow();
    expect(button(container, 'BYOK')).toBeTruthy();
  });

  it('shows regions and offers both directions of the region filter only when enabled', () => {
    const props = modelProps({
      filters: { ...NO_POLICY_FILTERS, region: 'not-eu' },
      onFiltersChange: jest.fn(),
      showRegions: true,
      filteredModelRows: modelRows.slice(0, 2),
      routePolicyByModelId: new Map([
        [
          'vendor/enable',
          {
            noTraining: true,
            zdr: true,
            safetyRetention: false,
            openRouterRequired: false,
            byokRequired: false,
            hasUnrestrictedRoute: true,
            inferenceRegions: ['us', 'jp'],
          },
        ],
      ]),
    });
    const container = mount(createElement(ModelsTab, props));
    expect(headers(container)[4]).toBe('Regions');
    const cells = [...container.querySelectorAll('tbody tr')].map(
      row => row.querySelectorAll('td')[4]
    );
    expect([...cells[0].querySelectorAll('li')].map(item => item.title)).toEqual([
      'United States',
      'Japan',
    ]);
    expect(cells[1].textContent).toBe('—');
    expect(container.textContent).toContain('If you set the inference region to European Union');
    for (const [label, region] of [
      ['Japan', 'jp'],
      ['Not in Japan', 'not-jp'],
    ]) {
      click(button(container, label));
      expect(props.onFiltersChange).toHaveBeenLastCalledWith({ ...NO_POLICY_FILTERS, region });
    }
    click(button(container, 'Clear filters'));
    expect(props.onFiltersChange).toHaveBeenLastCalledWith(NO_POLICY_FILTERS);
    act(() => root?.render(createElement(ModelsTab, { ...props, showRegions: false })));
    expect(headers(container)).not.toContain('Regions');
    expect(() => button(container, 'Not in Japan')).toThrow();
  });

  it('does not show safety-only retention as ZDR', () => {
    const model = defaultProviders[0].models[0];
    const [row] = buildProviderRows([
      {
        ...defaultProviders[0],
        models: [model, { ...model, endpoint: { data_policy: { safetyRetention: true } } }],
      },
    ] as never);
    const providers = mount(
      createElement(ProvidersTab, providerProps({ filteredProviderRows: [row] }))
    );
    expect(providers.querySelectorAll('tbody td')[4].textContent).toBe('Safety only');
    act(() =>
      root?.render(
        createElement(
          ModelsTab,
          modelProps({
            filteredModelRows: [modelRows[0]],
            routePolicyByModelId: new Map([
              [
                'vendor/enable',
                {
                  noTraining: true,
                  zdr: true,
                  safetyRetention: true,
                  openRouterRequired: false,
                  byokRequired: false,
                  hasUnrestrictedRoute: true,
                  inferenceRegions: [],
                },
              ],
            ]),
          })
        )
      )
    );
    expect(providers.querySelectorAll('tbody td')[3].textContent).toBe('Safety only');
  });

  it('marks providers whose models all require OpenRouter or BYOK', () => {
    const endpoint = (required: boolean) => (required ? { openrouter_required: true } : {});
    const provider = (slug: string, required: boolean[]) => ({
      ...defaultProviders[0],
      slug,
      displayName: slug,
      models: required.map((value, index) => ({
        slug: `vendor/model-${index}`,
        name: `Model ${index}`,
        endpoint: endpoint(value),
      })),
    });
    const rows = buildProviderRows(
      [
        provider('all', [true, true]),
        provider('byok', [false]),
        provider('some', [true, false]),
      ] as never,
      undefined,
      (modelId, slug) => slug === 'byok' || (slug === 'some' && modelId === 'vendor/model-0')
    );
    const container = mount(
      createElement(
        ProvidersTab,
        providerProps({ filteredProviderRows: rows, showOpenRouterRequired: true })
      )
    );
    const icons = Array.from(container.querySelectorAll('tbody tr')).map(row =>
      Array.from(row.querySelectorAll('[role="img"]')).map(icon => icon.getAttribute('aria-label'))
    );
    expect(icons).toEqual([['OpenRouter required'], ['BYOK required'], []]);
    act(() =>
      root?.render(createElement(ProvidersTab, providerProps({ filteredProviderRows: rows })))
    );
    expect(container.querySelector('[aria-label="OpenRouter required"]')).toBeNull();
  });

  it('mounts only a bounded window of rows for a large catalog and reaches the final row', () => {
    const rows: ModelRow[] = Array.from({ length: 604 }, (_, index) => ({
      modelId: `vendor/model-${index}`,
      modelName: `Model ${index}`,
      providerSlugs: ['one'],
      preferredIndex: undefined,
    }));
    const container = mount(createElement(ModelsTab, modelProps({ filteredModelRows: rows })));
    const table = container.querySelector('[aria-label="Models"]');
    if (!table) throw new Error('Models table missing');
    const dataRows = () =>
      Array.from(table.querySelectorAll('tbody tr')).filter(row => row.querySelector('input'));
    expect(dataRows().length).toBeGreaterThan(0);
    expect(dataRows().length).toBeLessThan(40);
    expect(table.getAttribute('aria-rowcount')).toBe('605');

    const list = scrollableList(container);
    list.scrollTo(604 * modelsTabModule.MODELS_TABLE_ROW_HEIGHT);
    expect(dataRows().length).toBeLessThan(40);
    expect(dataRows().at(-1)?.textContent).toContain('Model 603');
  });

  it('windows models against the page instead of a nested scroll area', () => {
    const rows: ModelRow[] = Array.from({ length: 604 }, (_, index) => ({
      modelId: `vendor/model-${index}`,
      modelName: `Model ${index}`,
      providerSlugs: ['one'],
      preferredIndex: undefined,
    }));
    const container = mount(createElement(ModelsTab, modelProps({ filteredModelRows: rows })));
    const wrapper = container.querySelector('[aria-label="Models"]')?.parentElement;
    if (!wrapper) throw new Error('Models table missing');
    expect(wrapper.className).not.toContain('overflow-y-auto');
    expect(wrapper.className).toContain('[overflow-anchor:none]');

    const renderedIds = () =>
      Array.from(container.querySelectorAll('tr[data-model-id]')).map(row =>
        row.getAttribute('data-model-id')
      );
    const scrollPageTo = (top: number) => {
      Object.defineProperty(wrapper, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top }),
      });
      act(() => {
        window.dispatchEvent(new Event('scroll'));
        flushAnimationFrames();
      });
    };
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 960 });
    const restoreDom = cleanup;
    cleanup = () => {
      // linkedom writes window properties through to the shared global object.
      Reflect.deleteProperty(window, 'innerHeight');
      restoreDom?.();
    };
    scrollPageTo(300);
    expect(renderedIds()[0]).toBe('vendor/model-0');
    // 20 rows fill the page, plus 8 rows of overscan.
    expect(renderedIds()).toHaveLength(28);

    scrollPageTo(-100 * modelsTabModule.MODELS_TABLE_ROW_HEIGHT);
    expect(renderedIds()[0]).toBe('vendor/model-92');
    expect(renderedIds().at(-1)).toBe('vendor/model-127');

    scrollPageTo(-604 * modelsTabModule.MODELS_TABLE_ROW_HEIGHT);
    expect(renderedIds().at(-1)).toBe('vendor/model-603');
  });

  it.each(['models', 'providers'] as const)(
    'returns to the first row when the %s search changes mid-list',
    kind => {
      const element = (search: string) =>
        kind === 'models'
          ? createElement(ModelsTab, modelProps({ search }))
          : createElement(ProvidersTab, providerProps({ search }));
      const container = mount(element(''));
      const list = scrollableList(container);
      list.scrollTo(1000);
      act(() => root?.render(element('')));
      expect(list.scrollIntoView).not.toHaveBeenCalled();
      act(() => root?.render(element('a')));
      expect(list.scrollIntoView).toHaveBeenCalledTimes(1);
      // Already at the first row.
      act(() => root?.render(element('ab')));
      expect(list.scrollIntoView).toHaveBeenCalledTimes(1);
    }
  );

  it('captures scroll events so scrolling the drawer body updates the visible models', () => {
    const container = mount(createElement(ModelsTab, modelProps()));
    expect(container.querySelector('[aria-label="Models"]')).not.toBeNull();
    // linkedom does not deliver non-bubbling events to capturing listeners, so check the option.
    const addEventListener = jest.spyOn(window, 'addEventListener');
    try {
      act(() => root?.render(createElement(ModelsTab, modelProps({ search: 'model' }))));
      expect(addEventListener).toHaveBeenCalledWith(
        'scroll',
        expect.any(Function),
        expect.objectContaining({ capture: true })
      );
    } finally {
      addEventListener.mockRestore();
    }
  });

  it('collapses the policy help until it is requested', () => {
    const container = mount(createElement(ProvidersTab, providerProps()));
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-controls]');
    if (!toggle) throw new Error('Policy help toggle missing');
    const help = container.ownerDocument.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(help?.hasAttribute('hidden')).toBe(true);
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(help?.hasAttribute('hidden')).toBe(false);
  });

  it('keeps spacer rows from reserving width for columns hidden in narrow containers', () => {
    const rows: ModelRow[] = Array.from({ length: 40 }, (_, index) => ({
      modelId: `vendor/model-${index}`,
      modelName: `Model ${index}`,
      providerSlugs: ['one'],
      preferredIndex: undefined,
    }));
    const container = mount(
      createElement(
        ModelsTab,
        modelProps({
          filteredModelRows: rows,
          showDetails: true,
          showRegions: true,
          routePolicyByModelId: new Map(),
          providerGrantsByModelId: new Map(),
        })
      )
    );
    const table = container.querySelector('[aria-label="Models"]');
    if (!table) throw new Error('Models table missing');
    const spacerCells = Array.from(table.querySelectorAll('tbody tr[aria-hidden="true"] td'));
    expect(spacerCells.length).toBeGreaterThan(0);
    for (const cell of spacerCells) {
      expect(cell.hasAttribute('colspan')).toBe(false);
    }
  });

  it('uses the real minimum row height and measured taller rows for spacer offsets', () => {
    const rows: ModelRow[] = Array.from({ length: 30 }, (_, index) => ({
      modelId: `vendor/model-${index}`,
      modelName: `Model ${index}`,
      providerSlugs: ['one'],
      preferredIndex: undefined,
    }));
    const props = modelProps({ filteredModelRows: rows });
    const container = mount(createElement(ModelsTab, props));
    const table = container.querySelector('[aria-label="Models"]');
    if (!table) throw new Error('Models table missing');
    const spacerHeights = () =>
      Array.from(table.querySelectorAll('tbody tr[aria-hidden="true"] td')).map(
        cell => (cell as HTMLElement).style.height
      );
    // The initial window renders 20 rows, leaving 10 rows of 48px bottom spacer.
    expect(spacerHeights()).toEqual(['480px']);

    const tallRow = table.querySelector('tbody tr[data-model-id="vendor/model-0"]');
    if (!tallRow) throw new Error('First model row missing');
    Object.defineProperty(tallRow, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: 96, width: 0 }),
    });
    act(() =>
      root?.render(
        createElement(ModelsTab, {
          ...props,
          canEdit: false,
          filteredModelRows: [...rows],
        })
      )
    );
    // Measuring the first row at 96px shifts the visible window to 19 rows.
    expect(spacerHeights()).toEqual(['528px']);
  });

  it('keeps the scroll window when only layout props change and resets it on filter changes', () => {
    const rows: ModelRow[] = Array.from({ length: 100 }, (_, index) => ({
      modelId: `vendor/model-${index}`,
      modelName: `Model ${index}`,
      providerSlugs: ['one'],
      preferredIndex: undefined,
    }));
    const props = modelProps({ filteredModelRows: rows });
    const container = mount(createElement(ModelsTab, props));
    const table = container.querySelector('[aria-label="Models"]');
    if (!table) throw new Error('Models table missing');
    const list = scrollableList(container);
    const firstRenderedModelId = () =>
      table.querySelector('tbody tr[data-model-id]')?.getAttribute('data-model-id');
    const spacerHeights = () =>
      Array.from(table.querySelectorAll('tbody tr[aria-hidden="true"] td')).map(
        cell => (cell as HTMLElement).style.height
      );

    const scrollTop = 30 * modelsTabModule.MODELS_TABLE_ROW_HEIGHT;
    list.scrollTo(scrollTop);
    // Scrolled to row 30 with 8 rows of overscan above it.
    expect(firstRenderedModelId()).toBe('vendor/model-22');
    expect(spacerHeights()).toEqual(['1056px', '2400px']);

    // Changing a layout-only prop invalidates measured row heights but keeps the scroll offset.
    act(() => root?.render(createElement(ModelsTab, { ...props, showDetails: true })));
    expect(firstRenderedModelId()).toBe('vendor/model-22');
    expect(spacerHeights()).toEqual(['1056px', '2400px']);
    expect(list.scrollIntoView).not.toHaveBeenCalled();

    // Changing a filter prop still resets the scroll position to the top.
    act(() => root?.render(createElement(ModelsTab, { ...props, search: 'model' })));
    expect(firstRenderedModelId()).toBe('vendor/model-0');
    expect(spacerHeights()).toEqual(['3840px']);
    expect(list.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('resets the rendered window to the top after scrolling within a small result set', () => {
    const rowsFor = (count: number): ModelRow[] =>
      Array.from({ length: count }, (_, index) => ({
        modelId: `vendor/model-${index}`,
        modelName: `Model ${index}`,
        providerSlugs: ['one'],
        preferredIndex: undefined,
      }));
    const props = modelProps({ filteredModelRows: rowsFor(28) });
    const container = mount(createElement(ModelsTab, props));
    const table = container.querySelector('[aria-label="Models"]');
    if (!table) throw new Error('Models table missing');
    const list = scrollableList(container);
    const firstRenderedModelId = () =>
      table.querySelector('tbody tr[data-model-id]')?.getAttribute('data-model-id');

    // 28 rows render in one continuous window, so scrolling does not change start/end.
    const maxScrollTop =
      28 * modelsTabModule.MODELS_TABLE_ROW_HEIGHT - modelsTabModule.MODELS_TABLE_VIEWPORT_HEIGHT;
    list.scrollTo(maxScrollTop);
    expect(firstRenderedModelId()).toBe('vendor/model-8');

    // Expanding the result set must reset the window to the first row at scroll position 0.
    act(() =>
      root?.render(
        createElement(ModelsTab, {
          ...props,
          search: 'model',
          filteredModelRows: rowsFor(100),
        })
      )
    );
    expect(firstRenderedModelId()).toBe('vendor/model-0');
    const spacerHeights = Array.from(table.querySelectorAll('tbody tr[aria-hidden="true"] td')).map(
      cell => (cell as HTMLElement).style.height
    );
    expect(spacerHeights).toEqual(['3840px']);
    expect(list.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('recomputes the window from the current scroll position after height changes', () => {
    const rows: ModelRow[] = Array.from({ length: 40 }, (_, index) => ({
      modelId: `vendor/model-${index}`,
      modelName: `Model ${index}`,
      providerSlugs: ['one'],
      preferredIndex: undefined,
    }));
    const props = modelProps({ filteredModelRows: rows });
    const container = mount(createElement(ModelsTab, props));
    const table = container.querySelector('[aria-label="Models"]');
    if (!table) throw new Error('Models table missing');
    const list = scrollableList(container);
    const firstRenderedModelId = () =>
      table.querySelector('tbody tr[data-model-id]')?.getAttribute('data-model-id');
    // Both positions render the same window under uniform 48px rows.
    list.scrollTo(500);
    expect(firstRenderedModelId()).toBe('vendor/model-2');
    list.scrollTo(505);
    expect(firstRenderedModelId()).toBe('vendor/model-2');

    // A taller rendered row shifts later offsets and changes the window at 505.
    const tallRow = table.querySelector('tbody tr[data-model-id="vendor/model-2"]');
    if (!tallRow) throw new Error('Second model row missing');
    Object.defineProperty(tallRow, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: 72, width: 0 }),
    });
    act(() =>
      root?.render(
        createElement(ModelsTab, {
          ...props,
          canEdit: false,
          filteredModelRows: [...rows],
        })
      )
    );
    expect(firstRenderedModelId()).toBe('vendor/model-2');

    // Scrolling back to 500 must use 500's window rather than staying on 505's.
    list.scrollTo(500);
    expect(firstRenderedModelId()).toBe('vendor/model-1');
  });

  it('computes variable-height windows and bounds measured row height caching', () => {
    const rowHeights = [48, 96, 48, 48, 48, 48, 48, 48, 48, 48];
    expect(modelsTabModule.computeModelsTableLayout(rowHeights, 60, 100, 1)).toEqual({
      start: 0,
      end: 4,
      topSpacerHeight: 0,
      bottomSpacerHeight: 288,
      totalHeight: 528,
    });
    expect(
      modelsTabModule.computeModelsTableLayout(Array<number>(100).fill(48), 1000)
    ).toMatchObject({ start: 12, end: 41 });

    const ttl = modelsTabModule.MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS;
    const cache: Map<string, { height: number; measuredAt: number }> = new Map();
    const now = 10_000;
    modelsTabModule.updateModelsTableRowHeights(
      cache,
      [
        ['a', 72],
        ['b', 96],
      ],
      now
    );
    expect(cache.get('a')).toEqual({ height: 72, measuredAt: now });
    modelsTabModule.updateModelsTableRowHeights(cache, [['c', 120]], now + ttl + 1);
    expect([...cache.keys()]).toEqual(['c']);

    const bounded: Map<string, { height: number; measuredAt: number }> = new Map();
    modelsTabModule.updateModelsTableRowHeights(
      bounded,
      [
        ['m0', 48],
        ['m1', 72],
        ['m2', 96],
        ['m3', 120],
      ],
      20_000,
      3
    );
    expect([...bounded.keys()]).toEqual(['m1', 'm2', 'm3']);
  });

  it('coalesces scroll synchronization into one animation frame and cancels on unmount', () => {
    const rows: ModelRow[] = Array.from({ length: 400 }, (_, index) => ({
      modelId: `vendor/model-${index}`,
      modelName: `Model ${index}`,
      providerSlugs: ['one'],
      preferredIndex: undefined,
    }));
    const container = mount(createElement(ModelsTab, modelProps({ filteredModelRows: rows })));
    const list = scrollableList(container);
    list.getBoundingClientRect.mockClear();
    requestAnimationFrameStub.mockClear();
    cancelAnimationFrameStub.mockClear();

    list.moveTo(500);
    act(() => {
      for (let index = 0; index < 5; index += 1) {
        window.dispatchEvent(new Event('scroll'));
      }
    });
    // Scroll events do not synchronously read layout or schedule multiple frames.
    expect(list.getBoundingClientRect).not.toHaveBeenCalled();
    expect(requestAnimationFrameStub).toHaveBeenCalledTimes(1);
    expect(container.querySelector('tbody tr[data-model-id]')?.getAttribute('data-model-id')).toBe(
      'vendor/model-0'
    );

    act(() => flushAnimationFrames());
    expect(list.getBoundingClientRect).toHaveBeenCalledTimes(1);
    expect(container.querySelector('tbody tr[data-model-id]')?.getAttribute('data-model-id')).toBe(
      'vendor/model-2'
    );

    requestAnimationFrameStub.mockClear();
    act(() => {
      window.dispatchEvent(new Event('scroll'));
    });
    expect(requestAnimationFrameStub).toHaveBeenCalledTimes(1);
    const pendingFrame = requestAnimationFrameStub.mock.results[0]?.value as number;
    act(() => root?.unmount());
    root = undefined;
    expect(cancelAnimationFrameStub).toHaveBeenCalledWith(pendingFrame);
  });

  it('keeps one ResizeObserver and measures only newly rendered rows while scrolling', () => {
    const globals = globalThis as typeof globalThis & Record<string, unknown>;
    const previousObserver = globals.ResizeObserver;
    const instances: Array<{
      callback: ResizeObserverCallback;
      observed: Set<Element>;
      observe: jest.Mock<(target: Element) => void>;
      unobserve: jest.Mock<(target: Element) => void>;
      disconnect: jest.Mock<() => void>;
    }> = [];
    class TestResizeObserver {
      callback: ResizeObserverCallback;
      observed = new Set<Element>();
      observe = jest.fn((target: Element) => {
        this.observed.add(target);
      });
      unobserve = jest.fn((target: Element) => {
        this.observed.delete(target);
      });
      disconnect = jest.fn(() => {
        this.observed.clear();
      });
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        instances.push(this);
      }
    }
    globals.ResizeObserver = TestResizeObserver;
    try {
      const rows: ModelRow[] = Array.from({ length: 604 }, (_, index) => ({
        modelId: `vendor/model-${index}`,
        modelName: `Model ${index}`,
        providerSlugs: ['one'],
        preferredIndex: undefined,
      }));
      const container = mount(createElement(ModelsTab, modelProps({ filteredModelRows: rows })));
      const table = container.querySelector('[aria-label="Models"]');
      if (!table) throw new Error('Models table missing');
      const list = scrollableList(container);
      const dataRows = () =>
        Array.from(table.querySelectorAll('tbody tr[data-model-id]')) as HTMLElement[];
      const firstRow = dataRows()[0];
      const firstRowRect = jest.fn(() => ({ height: 48, width: 0 }));
      Object.defineProperty(firstRow, 'getBoundingClientRect', {
        configurable: true,
        value: firstRowRect,
      });

      expect(instances).toHaveLength(1);
      const observer = instances[0];
      expect(observer.observed.size).toBe(dataRows().length);
      const initialHeightReads = firstRowRect.mock.calls.length;
      const initialObserveCalls = observer.observe.mock.calls.length;

      list.scrollTo(modelsTabModule.MODELS_TABLE_ROW_HEIGHT);
      expect(instances).toHaveLength(1);
      expect(instances[0]).toBe(observer);
      expect(firstRowRect).toHaveBeenCalledTimes(initialHeightReads);
      expect(observer.observed.size).toBe(dataRows().length);
      expect(observer.observe.mock.calls.length).toBeGreaterThan(initialObserveCalls);

      list.scrollTo(100 * modelsTabModule.MODELS_TABLE_ROW_HEIGHT);
      expect(instances).toHaveLength(1);
      expect(instances[0]).toBe(observer);
      expect(observer.observed.size).toBe(dataRows().length);
      expect(observer.unobserve.mock.calls.length).toBeGreaterThan(0);
    } finally {
      if (previousObserver === undefined) Reflect.deleteProperty(globals, 'ResizeObserver');
      else globals.ResizeObserver = previousObserver;
    }
  });

  it('remeasures mounted rows whose cached height is pruned by the TTL', () => {
    const globals = globalThis as typeof globalThis & Record<string, unknown>;
    const previousObserver = globals.ResizeObserver;
    const instances: Array<{
      callback: ResizeObserverCallback;
      observed: Set<Element>;
    }> = [];
    class TestResizeObserver {
      callback: ResizeObserverCallback;
      observed = new Set<Element>();
      observe = (target: Element) => {
        this.observed.add(target);
      };
      unobserve = (target: Element) => {
        this.observed.delete(target);
      };
      disconnect = () => {
        this.observed.clear();
      };
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        instances.push(this);
      }
    }
    globals.ResizeObserver = TestResizeObserver;
    const realNow = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(realNow);
    try {
      const rows: ModelRow[] = Array.from({ length: 60 }, (_, index) => ({
        modelId: `vendor/model-${index}`,
        modelName: `Model ${index}`,
        providerSlugs: ['one'],
        preferredIndex: undefined,
      }));
      const container = mount(createElement(ModelsTab, modelProps({ filteredModelRows: rows })));
      const table = container.querySelector('[aria-label="Models"]');
      if (!table) throw new Error('Models table missing');
      const spacerHeights = () =>
        Array.from(table.querySelectorAll('tbody tr[aria-hidden="true"] td')).map(
          cell => (cell as HTMLElement).style.height
        );
      const row = (index: number) => {
        const element = table.querySelector(`tbody tr[data-model-id="vendor/model-${index}"]`);
        if (!element) throw new Error(`Model row ${index} missing`);
        return element;
      };
      const tallRow = row(0);
      const secondRow = row(1);
      Object.defineProperty(tallRow, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ height: 96, width: 0 }),
      });
      Object.defineProperty(secondRow, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ height: 48, width: 0 }),
      });
      const observer = instances[0];
      const notify = (target: Element) => {
        act(() =>
          observer.callback(
            [{ target } as ResizeObserverEntry],
            observer as unknown as ResizeObserver
          )
        );
      };

      notify(tallRow);
      expect(spacerHeights()).toEqual(['1968px']);

      nowSpy.mockReturnValue(realNow + modelsTabModule.MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS + 1);
      notify(secondRow);
      expect(spacerHeights()).toEqual(['1968px']);
    } finally {
      nowSpy.mockRestore();
      if (previousObserver === undefined) Reflect.deleteProperty(globals, 'ResizeObserver');
      else globals.ResizeObserver = previousObserver;
    }
  });

  it('remeasures already-rendered rows without ResizeObserver when the window changes', () => {
    const globals = globalThis as typeof globalThis & Record<string, unknown>;
    const previousObserver = globals.ResizeObserver;
    Reflect.deleteProperty(globals, 'ResizeObserver');
    try {
      const rows: ModelRow[] = Array.from({ length: 60 }, (_, index) => ({
        modelId: `vendor/model-${index}`,
        modelName: `Model ${index}`,
        providerSlugs: ['one'],
        preferredIndex: undefined,
      }));
      const container = mount(createElement(ModelsTab, modelProps({ filteredModelRows: rows })));
      const table = container.querySelector('[aria-label="Models"]');
      if (!table) throw new Error('Models table missing');
      const list = scrollableList(container);
      const tallRow = table.querySelector('tbody tr[data-model-id="vendor/model-0"]');
      if (!tallRow) throw new Error('First model row missing');
      Object.defineProperty(tallRow, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ height: 96, width: 0 }),
      });

      list.scrollTo(48);
      const spacerHeights = Array.from(
        table.querySelectorAll('tbody tr[aria-hidden="true"] td')
      ).map(cell => (cell as HTMLElement).style.height);
      expect(spacerHeights).toEqual(['1920px']);
    } finally {
      if (previousObserver === undefined) Reflect.deleteProperty(globals, 'ResizeObserver');
      else globals.ResizeObserver = previousObserver;
    }
  });

  it('reads each row height at most once and handles empty and invalid layouts', () => {
    const heights = Array.from({ length: 1000 }, (_, index) =>
      index % 7 === 0 ? 96 : index % 11 === 0 ? 72 : 48
    );
    let reads = 0;
    const tracked = new Proxy(heights, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const layout = modelsTabModule.computeModelsTableLayout(tracked, 5000, 560, 8);
    expect(reads).toBeLessThanOrEqual(heights.length);
    expect(layout.totalHeight).toBe(heights.reduce((total, height) => total + height, 0));

    expect(modelsTabModule.computeModelsTableLayout([], 100)).toEqual({
      start: 0,
      end: 0,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: 0,
    });
    expect(
      modelsTabModule.computeModelsTableLayout(
        [0, -10, Number.NaN, Number.POSITIVE_INFINITY, 60],
        50,
        100,
        1
      )
    ).toEqual({
      start: 0,
      end: 5,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: 252,
    });
  });

  it('omits organization-only model columns in group scope', () => {
    const container = mount(createElement(ModelsTab, modelProps({ scope: 'group' })));
    expect(headers(container)).toEqual(['Allowed', 'Model', 'Providers']);
  });

  it('shows provider headquarters and shared protections in columns', () => {
    const container = mount(
      createElement(
        ProvidersTab,
        providerProps({
          filteredProviderRows: [{ ...providerRows[0], headquarters: 'CN', zdr: false }],
        })
      )
    );
    expect(headers(container)).toEqual([
      'Allowed',
      'Provider',
      'Headquarters',
      'No training',
      'ZDR',
      'Models',
      'Enabled',
    ]);
    const cells = Array.from(container.querySelectorAll('tbody td')).map(item => item.textContent);
    expect(cells.slice(2)).toEqual(['🇨🇳 China', 'Reported', 'Not guaranteed—', '1', '0']);
  });

  for (const scope of ['organization', 'group'] as const) {
    it(`counts and changes only eligible shown models in ${scope} scope`, () => {
      const props = modelProps({ scope });
      const container = mount(createElement(ModelsTab, props));
      expect(container.textContent).toContain('Show enabled only');
      expect(container.textContent).toContain('2 enabled • 2 shown');
      const enable = button(container, 'Enable all shown (1)');
      const disable = button(container, 'Disable all shown (1)');
      expect(enable.disabled).toBe(false);
      expect(disable.disabled).toBe(false);
      click(enable);
      click(disable);
      expect(props.onSetModelsAllowed).toHaveBeenNthCalledWith(1, ['vendor/enable'], true);
      expect(props.onSetModelsAllowed).toHaveBeenNthCalledWith(2, ['vendor/enabled'], false);
    });

    it(`counts and changes only eligible shown providers in ${scope} scope`, () => {
      const props = providerProps({ scope });
      const container = mount(createElement(ProvidersTab, props));
      expect(container.textContent).toContain('Show enabled only');
      expect(container.textContent).toContain('2 enabled • 2 shown');
      const enable = button(container, 'Enable all shown (1)');
      const disable = button(container, 'Disable all shown (1)');
      expect(enable.disabled).toBe(false);
      expect(disable.disabled).toBe(false);
      click(enable);
      click(disable);
      expect(props.onSetProvidersEnabled).toHaveBeenNthCalledWith(1, ['enable'], true);
      expect(props.onSetProvidersEnabled).toHaveBeenNthCalledWith(2, ['enabled'], false);
    });
  }

  it('disables model bulk actions for empty and read-only results and hides them while loading', () => {
    const props = modelProps({ filteredModelRows: [] });
    const container = mount(createElement(ModelsTab, props));
    expect(button(container, 'Enable all shown (0)').disabled).toBe(true);
    expect(button(container, 'Disable all shown (0)').disabled).toBe(true);
    act(() => root?.render(createElement(ModelsTab, modelProps({ canEdit: false }))));
    expect(button(container, 'Enable all shown (1)').disabled).toBe(true);
    expect(button(container, 'Disable all shown (1)').disabled).toBe(true);
    act(() => root?.render(createElement(ModelsTab, modelProps({ isLoading: true }))));
    expect(container.textContent).toContain('Loading models...');
    expect(container.querySelector('button')).toBeNull();
  });

  it('disables provider bulk actions for empty and read-only results and hides them while loading', () => {
    const props = providerProps({ filteredProviderRows: [] });
    const container = mount(createElement(ProvidersTab, props));
    expect(button(container, 'Enable all shown (0)').disabled).toBe(true);
    expect(button(container, 'Disable all shown (0)').disabled).toBe(true);
    act(() => root?.render(createElement(ProvidersTab, providerProps({ canEdit: false }))));
    expect(button(container, 'Enable all shown (1)').disabled).toBe(true);
    expect(button(container, 'Disable all shown (1)').disabled).toBe(true);
    act(() => root?.render(createElement(ProvidersTab, providerProps({ isLoading: true }))));
    expect(container.textContent).toContain('Loading providers...');
    expect(container.textContent).not.toContain('able all shown');
  });

  it('empties enabled-only model results after disabling the shown rows', () => {
    function Harness() {
      const [enabled, setEnabled] = useState(new Set(['vendor/enabled']));
      return createElement(
        ModelsTab,
        modelProps({
          enabledOnly: true,
          allowedModelIds: enabled,
          filteredModelRows: modelRows.filter(row => enabled.has(row.modelId)),
          onSetModelsAllowed: (ids, next) =>
            setEnabled(current => {
              const result = new Set(current);
              ids.forEach(id => (next ? result.add(id) : result.delete(id)));
              return result;
            }),
        })
      );
    }
    const container = mount(createElement(Harness));
    expect(button(container, 'Enable all shown (0)').disabled).toBe(true);
    click(button(container, 'Disable all shown (1)'));
    expect(container.textContent).toContain('0 enabled • 0 shown');
    expect(button(container, 'Enable all shown (0)').disabled).toBe(true);
    expect(button(container, 'Disable all shown (0)').disabled).toBe(true);
    expect(container.textContent).not.toContain('Enabled model');
  });

  it('empties enabled-only provider results after disabling the shown rows', () => {
    function Harness() {
      const [enabled, setEnabled] = useState(new Set(['enabled']));
      return createElement(
        ProvidersTab,
        providerProps({
          enabledOnly: true,
          enabledProviderSlugs: enabled,
          filteredProviderRows: providerRows.filter(row => enabled.has(row.providerSlug)),
          onSetProvidersEnabled: (ids, next) =>
            setEnabled(current => {
              const result = new Set(current);
              ids.forEach(id => (next ? result.add(id) : result.delete(id)));
              return result;
            }),
        })
      );
    }
    const container = mount(createElement(Harness));
    expect(button(container, 'Enable all shown (0)').disabled).toBe(true);
    click(button(container, 'Disable all shown (1)'));
    expect(container.textContent).toContain('0 enabled • 0 shown');
    expect(button(container, 'Enable all shown (0)').disabled).toBe(true);
    expect(button(container, 'Disable all shown (0)').disabled).toBe(true);
    expect(container.textContent).not.toContain('Enabled provider');
  });

  it('filters by protections shared by every offering, even when models are disabled', () => {
    const model = defaultProviders[0].models[0];
    const safetyOnly = {
      ...model,
      endpoint: { data_policy: { training: false, retainsPrompts: false, safetyRetention: true } },
    };
    mockProviders = [
      {
        ...storedProviders[0],
        dataPolicy: { training: true, retainsPrompts: true },
        models: [safetyOnly],
      },
      {
        ...storedProviders[0],
        slug: 'mixed',
        displayName: 'Mixed provider',
        models: [
          model,
          {
            ...model,
            slug: 'vendor/retained',
            endpoint: { data_policy: { retainsPrompts: true } },
          },
        ],
      },
      {
        ...storedProviders[0],
        slug: 'unknown',
        displayName: 'Unknown provider',
        models: [
          safetyOnly,
          { ...model, slug: 'vendor/training', endpoint: { data_policy: { training: true } } },
        ],
      },
    ];
    const container = mount(
      createElement(ModelAccessPolicyEditor, {
        organizationId: 'organization',
        target: 'group',
        policy: {
          type: 'model_access',
          data: { mode: 'selected', model_allow_list: [], provider_allow_list: [] },
        },
        onSave: jest.fn(),
        onCancel: jest.fn(),
      })
    );
    const options = (text: string) =>
      [...container.querySelectorAll('button')].filter(item => item.textContent === text);
    click(options('Reported')[0]);
    expect(container.textContent).toContain('Shown provider');
    expect(container.textContent).toContain('Mixed provider');
    expect(container.textContent).not.toContain('Unknown provider');
    click(options('Not guaranteed')[1]);
    expect(container.textContent).not.toContain('Shown provider');
    expect(container.textContent).toContain('Mixed provider');
    expect(container.textContent).not.toContain('Unknown provider');
  });

  it.each([
    { rules: [], shown: true },
    { rules: undefined, shown: false },
  ])('filters providers by requirement only with known BYOK rules: %j', ({ rules, shown }) => {
    mockByokRules = rules;
    const container = mount(
      createElement(ModelAccessPolicyEditor, {
        organizationId: 'organization',
        target: 'group',
        policy: {
          type: 'model_access',
          data: { mode: 'selected', model_allow_list: [], provider_allow_list: [] },
        },
        onSave: jest.fn(),
        onCancel: jest.fn(),
      })
    );
    const providers = () => container.querySelectorAll('[aria-label="Providers"] tbody tr').length;
    expect(providers()).toBe(1);
    click(button(container, 'None'));
    expect(providers()).toBe(shown ? 1 : 0);
    click(button(container, 'OpenRouter or BYOK'));
    expect(providers()).toBe(0);
  });

  it('saves the full model catalog and hidden selections from both tabs', () => {
    const visibleModelIds = Array.from({ length: 604 }, (_, index) => `vendor/model-${index}`);
    const hiddenModelIds = ['vendor/hidden-one', 'vendor/hidden-two', 'vendor/hidden-three'];
    mockProviders = [
      {
        ...storedProviders[0],
        models: visibleModelIds.map(slug => ({ slug, name: slug, endpoint: {} })),
      },
    ];
    const savedPolicies: OrganizationGroupModelAccessPolicy[] = [];
    const container = mount(
      createElement(ModelAccessPolicyEditor, {
        organizationId: 'organization',
        target: 'group',
        policy: {
          type: 'model_access',
          data: {
            mode: 'selected',
            model_allow_list: hiddenModelIds,
            provider_allow_list: ['hidden-provider'],
          },
        },
        onSave: policy => savedPolicies.push(policy),
        onCancel: jest.fn(),
      })
    );

    click(button(container, 'Enable all shown (604)'));
    click(button(container, 'Apply'));
    click(button(container, 'Enable all shown (1)'));
    click(button(container, 'Apply'));

    expect(savedPolicies).toHaveLength(2);
    for (const [index, policy] of savedPolicies.entries()) {
      expect(OrganizationGroupModelAccessPolicySchema.safeParse(policy).success).toBe(true);
      expect(policy.data.mode).toBe('selected');
      if (policy.data.mode !== 'selected') throw new Error('Expected selected policy');
      expect(policy.data.model_allow_list).toHaveLength(607);
      expect(policy.data.model_allow_list).toEqual(
        expect.arrayContaining([...visibleModelIds, ...hiddenModelIds])
      );
      expect(policy.data.provider_allow_list).toEqual(
        index === 0 ? ['hidden-provider'] : ['hidden-provider', 'shown-provider']
      );
    }
  });

  it('preserves hidden group selections when bulk actions are saved', () => {
    const onSave = jest.fn();
    const container = mount(
      createElement(ModelAccessPolicyEditor, {
        organizationId: 'organization',
        target: 'group',
        policy: {
          type: 'model_access',
          data: {
            mode: 'selected',
            model_allow_list: ['vendor/hidden-model'],
            provider_allow_list: ['hidden-provider'],
          },
        },
        onSave,
        onCancel: jest.fn(),
      })
    );
    const enables = Array.from(container.querySelectorAll('button')).filter(
      item => item.textContent?.trim() === 'Enable all shown (1)'
    );
    expect(enables).toHaveLength(2);
    enables.forEach(click);
    click(button(container, 'Apply'));
    expect(onSave).toHaveBeenLastCalledWith({
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: ['vendor/hidden-model', 'vendor/shown-model'],
        provider_allow_list: ['hidden-provider', 'shown-provider'],
      },
    });
    const disables = Array.from(container.querySelectorAll('button')).filter(
      item => item.textContent?.trim() === 'Disable all shown (1)'
    );
    expect(disables).toHaveLength(2);
    disables.forEach(click);
    click(button(container, 'Apply'));
    expect(onSave).toHaveBeenLastCalledWith({
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: ['vendor/hidden-model'],
        provider_allow_list: ['hidden-provider'],
      },
    });
  });

  describe('group policy display', () => {
    const catalogProvider = (slug: string, displayName: string, modelNames: string[]) => ({
      ...storedProviders[0],
      slug,
      displayName,
      models: modelNames.map(name => ({ slug: `vendor/${name}`, name, endpoint: {} })),
    });
    const catalog = [
      catalogProvider('one', 'Provider One', ['alpha', 'beta']),
      catalogProvider('two', 'Provider Two', ['beta', 'gamma', 'delta']),
    ];

    function mountEditor(
      lists: { model_allow_list: string[]; provider_allow_list: string[] },
      target: 'default' | 'group' = 'group'
    ) {
      const onSave = jest.fn();
      const container = mount(
        createElement(ModelAccessPolicyEditor, {
          organizationId: 'organization',
          target,
          policy: { type: 'model_access', data: { mode: 'selected', ...lists } },
          onSave,
          onCancel: jest.fn(),
        })
      );
      return { container, onSave };
    }

    const modelTable = (container: HTMLElement) =>
      Array.from(container.querySelectorAll('[aria-label="Models"] tbody tr')).map(row => ({
        name: row.querySelector('label .font-medium')?.textContent,
        checked: row.querySelector('input')?.checked,
        grantedBy: row.querySelector('td:last-child')?.textContent?.trim(),
      }));

    function showEnabledModelsOnly(container: HTMLElement) {
      const checkbox = Array.from(container.querySelectorAll('label'))
        .find(label => label.textContent === 'Show enabled only')
        ?.querySelector('input');
      if (!checkbox) throw new Error('Show enabled only missing');
      // linkedom does not toggle a clicked checkbox.
      Object.defineProperty(checkbox, 'checked', { value: true, writable: true });
      click(checkbox);
    }

    it('marks models granted by an enabled provider without saving them', () => {
      mockProviders = catalog;
      const lists = { model_allow_list: ['vendor/gamma'], provider_allow_list: ['one'] };
      const { container, onSave } = mountEditor(lists);

      expect(modelTable(container)).toEqual([
        { name: 'alpha', checked: false, grantedBy: 'Provider One' },
        { name: 'beta', checked: false, grantedBy: 'Provider One' },
        { name: 'delta', checked: false, grantedBy: '—' },
        { name: 'gamma', checked: true, grantedBy: '—' },
      ]);
      expect(container.textContent).toContain('1 enabled • 2 more granted by providers • 4 shown');

      showEnabledModelsOnly(container);
      expect(modelTable(container).map(row => row.name)).toEqual(['alpha', 'beta', 'gamma']);
      // Enabling the listed models would also allow them on every other provider.
      expect(button(container, 'Enable all shown (0)').disabled).toBe(true);

      click(button(container, 'Apply'));
      expect(onSave).toHaveBeenCalledWith({
        type: 'model_access',
        data: { mode: 'selected', ...lists },
      });
    });

    it('names every enabled provider that grants a model', () => {
      mockProviders = catalog;
      const { container } = mountEditor({
        model_allow_list: ['vendor/beta'],
        provider_allow_list: ['one', 'two'],
      });
      expect(modelTable(container)[1]).toEqual({
        name: 'beta',
        checked: true,
        grantedBy: 'Provider One+1',
      });
      expect(
        container.querySelector('[aria-label="+1: also granted by Provider Two"]')
      ).not.toBeNull();
      expect(container.textContent).toContain('1 enabled • 3 more granted by providers • 4 shown');
    });

    it('does not count routers while the virtual provider is enabled alone', () => {
      mockProviders = [catalogProvider('virtual', 'Virtual', ['router']), catalog[0]];
      const enabledCount = (container: HTMLElement) =>
        Array.from(container.querySelectorAll('[aria-label="Providers"] tbody tr'))
          .find(row => row.textContent?.includes('Virtual'))
          ?.querySelector('td:last-child')?.textContent;
      const warning = 'Enable another provider to grant them.';

      const alone = mountEditor({ model_allow_list: [], provider_allow_list: ['virtual'] });
      expect(enabledCount(alone.container)).toBe('0');
      expect(alone.container.textContent).toContain(warning);
      act(() => root?.unmount());
      cleanup?.();

      const both = mountEditor({ model_allow_list: [], provider_allow_list: ['one', 'virtual'] });
      expect(enabledCount(both.container)).toBe('1');
      expect(both.container.textContent).not.toContain(warning);
    });

    it('counts selected, granted, duplicate, and endpoint models per provider', () => {
      mockProviders = [
        {
          ...storedProviders[0],
          slug: 'one',
          displayName: 'Provider One',
          models: [
            { slug: 'vendor/selected', name: 'Selected', endpoint: {} },
            { slug: 'vendor/selected', name: 'Selected duplicate', endpoint: {} },
            { slug: 'vendor/granted', name: 'Granted', endpoint: {} },
            {
              slug: 'vendor/non-endpoint',
              name: 'Non endpoint',
              endpoint: undefined as unknown as {},
            },
          ],
        },
        {
          ...storedProviders[0],
          slug: 'two',
          displayName: 'Provider Two',
          models: [
            { slug: 'vendor/granted', name: 'Granted', endpoint: {} },
            { slug: 'vendor/ignored', name: 'Ignored', endpoint: undefined as unknown as {} },
          ],
        },
      ];
      const { container } = mountEditor({
        model_allow_list: ['vendor/selected', 'vendor/non-endpoint'],
        provider_allow_list: ['two'],
      });
      const rows = container.querySelectorAll('[aria-label="Providers"] tbody tr');
      const counts = Array.from(rows, row => row.querySelector('td:last-child')?.textContent);
      expect(counts).toEqual(['2', '1']);
    });

    it('keeps the first provider when normalized slugs repeat, even without endpoints', () => {
      mockProviders = [
        {
          ...storedProviders[0],
          slug: 'Shown-Provider',
          displayName: 'Earlier provider',
          models: [
            {
              slug: 'vendor/shown-model',
              name: 'Shown model',
              endpoint: undefined as unknown as {},
            },
          ],
        },
        {
          ...storedProviders[0],
          slug: 'shown-provider',
          displayName: 'Later provider',
          models: [{ slug: 'vendor/shown-model', name: 'Shown model', endpoint: {} }],
        },
      ];
      const { container } = mountEditor({
        model_allow_list: ['vendor/shown-model'],
        provider_allow_list: ['shown-provider'],
      });
      const rows = Array.from(container.querySelectorAll('[aria-label="Providers"] tbody tr'));
      expect(rows).toHaveLength(1);
      expect(rows[0].textContent).toContain('Later provider');
      expect(rows[0].querySelector('td:last-child')?.textContent).toBe('0');
    });

    it('keeps filtered models stable on selection toggles while enabled-only is off', async () => {
      mockProviders = catalog;
      const { container } = mountEditor({
        model_allow_list: [],
        provider_allow_list: [],
      });
      const filterSpy = jest.mocked((await import('./policyFilters')).filterModelRows);
      filterSpy.mockClear();

      const modelCheckbox = container.querySelector<HTMLInputElement>(
        '[aria-label="Models"] tbody input[type="checkbox"]'
      );
      if (!modelCheckbox) throw new Error('Model checkbox missing');
      Object.defineProperty(modelCheckbox, 'checked', { value: true, writable: true });
      click(modelCheckbox);
      expect(filterSpy).not.toHaveBeenCalled();

      const providerCheckbox = container.querySelector<HTMLInputElement>(
        '[aria-label="Providers"] tbody input[type="checkbox"]'
      );
      if (!providerCheckbox) throw new Error('Provider checkbox missing');
      Object.defineProperty(providerCheckbox, 'checked', { value: true, writable: true });
      click(providerCheckbox);
      expect(filterSpy).not.toHaveBeenCalled();

      showEnabledModelsOnly(container);
      expect(filterSpy).toHaveBeenCalledTimes(1);
      expect(modelTable(container).map(row => row.name)).toEqual(['alpha', 'beta']);

      filterSpy.mockClear();
      const selectedModelCheckbox = container.querySelector<HTMLInputElement>(
        '[aria-label="Models"] tbody input[type="checkbox"]'
      );
      if (!selectedModelCheckbox) throw new Error('Selected model checkbox missing');
      Object.defineProperty(selectedModelCheckbox, 'checked', { value: false, writable: true });
      click(selectedModelCheckbox);
      expect(filterSpy).toHaveBeenCalledTimes(1);
      expect(modelTable(container).map(row => row.name)).toEqual(['alpha', 'beta']);

      filterSpy.mockClear();
      const selectedProviderCheckbox = container.querySelector<HTMLInputElement>(
        '[aria-label="Providers"] tbody input[type="checkbox"]'
      );
      if (!selectedProviderCheckbox) throw new Error('Selected provider checkbox missing');
      Object.defineProperty(selectedProviderCheckbox, 'checked', { value: false, writable: true });
      click(selectedProviderCheckbox);
      expect(filterSpy).toHaveBeenCalledTimes(1);
      expect(modelTable(container).map(row => row.name)).toEqual([]);
    });

    it('normalizes provider and model IDs linearly and not again on selection toggles', async () => {
      const providerCount = 40;
      const modelsPerProvider = 3;
      mockProviders = Array.from({ length: providerCount }, (_, providerIndex) =>
        catalogProvider(
          `provider-${providerIndex}`,
          `Provider ${providerIndex}`,
          Array.from(
            { length: modelsPerProvider },
            (_, modelIndex) => `model-${providerIndex}-${modelIndex}`
          )
        )
      );
      const totalModels = providerCount * modelsPerProvider;
      const modelAccessModule = await import('@kilocode/app-shared/organizations/model-access');
      const inferenceProviderIdModule =
        await import('@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id');
      const modelSpy = jest.mocked(modelAccessModule.normalizeModelId);
      const providerSpy = jest.mocked(inferenceProviderIdModule.normalizeInferenceProviderId);
      modelSpy.mockClear();
      providerSpy.mockClear();
      try {
        const { container } = mountEditor({
          model_allow_list: ['vendor/model-0-0'],
          provider_allow_list: ['provider-0'],
        });
        expect(providerSpy.mock.calls.length).toBeLessThanOrEqual(
          3 * totalModels + 6 * providerCount
        );
        expect(modelSpy.mock.calls.length).toBeLessThanOrEqual(3 * totalModels + 30);

        providerSpy.mockClear();
        modelSpy.mockClear();
        const checkbox = container.querySelector<HTMLInputElement>(
          '[aria-label="Models"] tbody input[type="checkbox"]'
        );
        if (!checkbox) throw new Error('Model checkbox missing');
        Object.defineProperty(checkbox, 'checked', { value: true, writable: true });
        click(checkbox);

        expect(providerSpy).not.toHaveBeenCalled();
        expect(modelSpy.mock.calls.length).toBeLessThanOrEqual(2);
      } finally {
        modelSpy.mockClear();
        providerSpy.mockClear();
      }
    });

    it('counts only catalog selections and keeps the others in the saved policy', () => {
      mockProviders = catalog;
      const lists = {
        model_allow_list: ['vendor/alpha', 'vendor/retired'],
        provider_allow_list: ['retired-one', 'retired-two', 'two'],
      };
      const { container, onSave } = mountEditor(lists);
      expect(container.textContent).toContain('1 enabled • 3 more granted by providers • 4 shown');
      expect(container.textContent).toContain('1 enabled • 2 shown');
      expect(container.textContent).toContain(
        'Not in the current catalog, but kept in this policy: 1 model and 2 providers.'
      );
      click(button(container, 'Apply'));
      expect(onSave).toHaveBeenCalledWith({
        type: 'model_access',
        data: { mode: 'selected', ...lists },
      });
    });

    it('lists recommended models first without changing the saved policy', () => {
      mockProviders = catalog;
      mockPreferredModels = ['vendor/delta', 'vendor/beta'];
      const lists = {
        model_allow_list: ['vendor/alpha', 'vendor/delta'],
        provider_allow_list: [],
      };
      const { container, onSave } = mountEditor(lists);
      expect(modelTable(container).map(row => row.name)).toEqual([
        'delta',
        'beta',
        'alpha',
        'gamma',
      ]);
      click(button(container, 'Apply'));
      expect(onSave).toHaveBeenCalledWith({
        type: 'model_access',
        data: { mode: 'selected', ...lists },
      });
    });

    it('describes a group policy as an addition and the default policy as the default access', () => {
      const lists = { model_allow_list: [], provider_allow_list: [] };
      expect(mountEditor(lists, 'group').container.textContent).toContain(
        'This adds to any access they have from the default policy and their other groups.'
      );
      act(() => root?.unmount());
      cleanup?.();
      const text = mountEditor(lists, 'default').container.textContent;
      expect(text).toContain('This sets their default access, and group policies can add to it.');
      expect(text).not.toContain('Members of this group');
    });

    it('offers a retry when the catalog fails to load', () => {
      mockCatalogError = new Error('Catalog failed');
      const { container } = mountEditor({ model_allow_list: [], provider_allow_list: [] });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Catalog failed');
      click(button(container, 'Retry'));
      expect(mockRefetch).toHaveBeenCalledTimes(1);
    });
  });
});
