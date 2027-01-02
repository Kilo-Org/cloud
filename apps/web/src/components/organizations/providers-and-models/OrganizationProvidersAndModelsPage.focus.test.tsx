import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationProvidersAndModelsPage as OrganizationProvidersAndModelsPageComponent } from './OrganizationProvidersAndModelsPage';
import type * as PolicyPillsModule from './PolicyPills';

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({
    status: 'authenticated',
    identityPending: false,
    isAdmin: false,
  }),
}));
jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTestingSafe: () => ({ assumedRole: null }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({
    data: { id: 'org_123', plan: 'enterprise', settings: {} },
  }),
  useUpdateOrganizationSettings: () => ({ isPending: false, mutateAsync: jest.fn() }),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => {
  const models = [
    {
      slug: 'vendor/model',
      name: 'Model',
      context_length: 4096,
      description: 'Model description',
      author: 'Vendor',
      input_modalities: ['text'],
      output_modalities: ['text'],
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
  ];
  const providers = [
    {
      slug: 'provider-0',
      displayName: 'Provider 0',
      dataPolicy: {},
      byokOnly: false,
      models: [
        {
          slug: 'vendor/model',
          name: 'Model',
          output_modalities: ['text'],
          input_modalities: ['text'],
          endpoint: {
            pricing: { prompt: '1', completion: '2' },
            output_modalities: ['text'],
            openrouter_required: false,
          },
        },
      ],
    },
  ];
  return {
    useOpenRouterModels: (enabled: boolean) => ({
      data: enabled ? { data: [{ id: 'vendor/model', context_length: 4096 }] } : undefined,
    }),
    useOpenRouterModelsAndProviders: () => ({
      models,
      providers,
      isLoading: false,
      refetch: jest.fn(),
    }),
  };
});
jest.mock('@/components/shared/usePreferredModels', () => ({
  usePreferredModels: () => [],
}));
jest.mock('./useProvidersAndModelsAllowListsState', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    useProvidersAndModelsAllowListsState: () => {
      const [infoModelId, setInfoModelId] = ReactActual.useState<string | null>(null);
      const [infoProviderSlug, setInfoProviderSlug] = ReactActual.useState<string | null>(null);
      return {
        state: {
          status: 'ready',
          draftModels: { modelAllowList: [], pendingAutoEnable: [] },
          draftProviderAllowList: [],
          initialModels: { modelAllowList: [], pendingAutoEnable: [] },
          initialProviderAllowList: [],
          modelSearch: '',
          modelSelectedOnly: false,
          infoModelId,
          providerSearch: '',
          enabledProvidersOnly: false,
          modelFilters: { noTraining: 'all', zdr: 'all', requirement: 'all' },
          providerFilters: { noTraining: 'all', zdr: 'all', requirement: 'all' },
          providerHeadquartersFilter: [],
          infoProviderSlug,
        },
        dispatch: jest.fn(),
        selectors: {
          allProviderSlugsWithEndpoints: ['provider-0'],
          enabledProviderSlugs: new Set<string>(['provider-0']),
          allowedModelIds: new Set<string>(['vendor/model']),
          pendingAutoEnable: new Set<string>(),
          modelChanges: undefined,
          providerChanges: undefined,
          allModelIds: ['vendor/model'],
          modelProvidersIndex: new Map<string, Set<string>>([
            ['vendor/model', new Set(['provider-0'])],
          ]),
          hasUnsavedChanges: false,
        },
        actions: {
          toggleProvider: jest.fn(),
          setModelsAllowed: jest.fn(),
          resetToInitial: jest.fn(),
          setModelSearch: jest.fn(),
          setModelSelectedOnly: jest.fn(),
          setInfoModelId,
          setProviderSearch: jest.fn(),
          setEnabledProvidersOnly: jest.fn(),
          setModelFilters: jest.fn(),
          setProviderFilters: jest.fn(),
          setProviderHeadquartersFilter: jest.fn(),
          setInfoProviderSlug,
        },
      };
    },
  };
});
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      settings: {
        getGatewaySettings: { queryOptions: () => ({}) },
        getKiloByokOnlyProviderRules: { queryOptions: () => ({}) },
      },
    },
  }),
}));
jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock('@/components/ui/tabs', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const TabsContext = ReactActual.createContext<{
    value: string;
    setValue: (value: string) => void;
  }>({ value: 'models', setValue: () => {} });
  const Container = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('div', null, children);
  const Tabs = ({
    children,
    defaultValue,
  }: {
    children?: React.ReactNode;
    defaultValue?: string;
  }) => {
    const [value, setValue] = ReactActual.useState(defaultValue ?? 'models');
    return ReactActual.createElement(
      TabsContext.Provider,
      { value: { value, setValue } },
      ReactActual.createElement('div', null, children)
    );
  };
  const TabsTrigger = ({ children, value }: { children?: React.ReactNode; value: string }) => {
    const context = ReactActual.useContext(TabsContext);
    return ReactActual.createElement(
      'button',
      {
        type: 'button',
        'data-tab-trigger': value,
        onClick: () => context.setValue(value),
      },
      children
    );
  };
  const TabsContent = ({ children, value }: { children?: React.ReactNode; value: string }) => {
    const context = ReactActual.useContext(TabsContext);
    return context.value === value ? ReactActual.createElement('div', null, children) : null;
  };
  return {
    Tabs,
    TabsContent,
    TabsList: Container,
    TabsTrigger,
  };
});
jest.mock('@/components/SetPageTitle', () => ({ SetPageTitle: () => null }));
jest.mock('./ModelsTab', () => ({
  ModelsTab: (props: { onOpenModelDetails: (modelId: string) => void }) =>
    createElement(
      'button',
      {
        type: 'button',
        'data-open-model': props.onOpenModelDetails !== undefined,
        onClick: () => props.onOpenModelDetails('vendor/model'),
      },
      'Open model details'
    ),
}));
jest.mock('./ProvidersTab', () => ({
  ProvidersTab: (props: { onOpenProviderDetails: (providerSlug: string) => void }) =>
    createElement(
      'button',
      {
        type: 'button',
        'data-open-provider': props.onOpenProviderDetails !== undefined,
        onClick: () => props.onOpenProviderDetails('provider-0'),
      },
      'Open provider details'
    ),
}));
jest.mock('./AdvancedPoliciesTab', () => ({ AdvancedPoliciesTab: () => null }));
jest.mock('@/components/models/ModelSelectionStatusBar', () => ({
  ModelSelectionStatusBar: () => null,
  ModelSelectionDialogFooter: () => null,
}));
jest.mock('@/components/auto-routing/ClassifierBlockNotice', () => ({
  ClassifierBlockNotice: () => null,
}));
jest.mock('@/components/auto-routing/AutoRoutingModeCard', () => ({
  AutoRoutingModeCard: () => null,
}));
jest.mock('@/components/auto-routing/CustomRoutersCard', () => ({
  CustomRoutersCard: () => null,
}));
jest.mock('@/components/security-agent/MarkdownProse', () => ({ MarkdownProse: () => null }));
jest.mock('./ProviderLogo', () => ({ ProviderLogo: () => null }));
jest.mock('./InferenceRegionFlags', () => ({ InferenceRegionFlags: () => null }));
jest.mock('./PolicyPills', () => {
  const Actual = jest.requireActual<typeof PolicyPillsModule>('./PolicyPills');
  return {
    ...Actual,
    OfferingPriceCells: () => null,
    OfferingSummary: () => null,
    DataPrivacyCells: () => null,
  };
});

let OrganizationProvidersAndModelsPage: typeof OrganizationProvidersAndModelsPageComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(() => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

type LinkedomDocument = Document & { createElement: (tagName: string) => HTMLElement };

type DomEnvironment = {
  window: typeof globalThis;
  document: LinkedomDocument;
  container: HTMLElement;
  root: Root;
  activeElement: () => HTMLElement | null;
};

const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
let environment: DomEnvironment | null = null;
let restoreElementPrototype: (() => void) | null = null;

beforeEach(async () => {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: LinkedomDocument };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');

  let activeElement: HTMLElement | null = null;
  const HTMLElementCtor = window.HTMLElement as typeof HTMLElement;
  const originalFocus = HTMLElementCtor.prototype.focus;
  const originalBlur = HTMLElementCtor.prototype.blur;
  const originalTabIndex = Object.getOwnPropertyDescriptor(HTMLElementCtor.prototype, 'tabIndex');
  const focusElement = (element: HTMLElement) => {
    const previous = activeElement;
    activeElement = element;
    if (previous && previous !== element) {
      const focusOut = new window.Event('focusout', { bubbles: true });
      Object.defineProperty(focusOut, 'relatedTarget', { value: element });
      previous.dispatchEvent(focusOut);
    }
    element.dispatchEvent(new window.Event('focus'));
    const focusIn = new window.Event('focusin', { bubbles: true });
    Object.defineProperty(focusIn, 'relatedTarget', { value: previous });
    element.dispatchEvent(focusIn);
  };
  HTMLElementCtor.prototype.focus = function (this: HTMLElement) {
    focusElement(this);
  };
  HTMLElementCtor.prototype.blur = function (this: HTMLElement) {
    if (activeElement === this) activeElement = document.body;
  };
  Object.defineProperty(HTMLElementCtor.prototype, 'tabIndex', {
    configurable: true,
    get(this: HTMLElement) {
      const explicit = this.getAttribute('tabindex');
      if (explicit !== null) return Number(explicit);
      if (this.hasAttribute('disabled')) return -1;
      if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(this.tagName)) return 0;
      if (this.tagName === 'A' && this.hasAttribute('href')) return 0;
      return -1;
    },
    set(this: HTMLElement, value: number) {
      this.setAttribute('tabindex', String(value));
    },
  });
  restoreElementPrototype = () => {
    HTMLElementCtor.prototype.focus = originalFocus;
    HTMLElementCtor.prototype.blur = originalBlur;
    if (originalTabIndex) {
      Object.defineProperty(HTMLElementCtor.prototype, 'tabIndex', originalTabIndex);
    }
  };
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => activeElement,
  });
  Object.defineProperty(document, 'createTreeWalker', {
    configurable: true,
    value: (
      root: Node,
      _whatToShow?: number,
      filter?: { acceptNode?: (node: Element) => number }
    ) => {
      const nodes: Element[] = [];
      const collect = (node: Node) => {
        for (const child of Array.from(node.childNodes)) {
          if (child.nodeType === 1) {
            const element = child as Element;
            const accepted = filter?.acceptNode ? filter.acceptNode(element) : 1;
            if (accepted === 1) nodes.push(element);
            collect(element);
          }
        }
      };
      collect(root);
      let index = -1;
      return {
        get currentNode() {
          return index >= 0 ? nodes[index] : root;
        },
        nextNode() {
          index += 1;
          return index < nodes.length ? nodes[index] : null;
        },
      };
    },
  });

  const globals = {
    window,
    document,
    React,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MutationObserver: window.MutationObserver,
    NodeFilter: {
      SHOW_ELEMENT: 1,
      SHOW_TEXT: 4,
      SHOW_ALL: 0xffffffff,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
    },
    getComputedStyle: () => ({
      visibility: 'visible',
      display: 'block',
      animationName: 'none',
    }),
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
    cancelAnimationFrame: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(globals)) {
    previousGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing root container');
  const root = createRoot(container);
  environment = {
    window,
    document,
    container,
    root,
    activeElement: () => activeElement,
  };

  ({ OrganizationProvidersAndModelsPage } = await import('./OrganizationProvidersAndModelsPage'));
  await act(async () => {
    root.render(
      createElement(OrganizationProvidersAndModelsPage, {
        organizationId: 'org_123',
        role: 'owner' satisfies OrganizationRole,
      })
    );
  });
});

afterEach(async () => {
  if (environment) {
    await act(async () => environment?.root.unmount());
    environment = null;
  }
  restoreElementPrototype?.();
  restoreElementPrototype = null;
  for (const [name, descriptor] of previousGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  previousGlobals.clear();
});

async function flushEffects() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function dispatchKey(key: string, options: { shiftKey?: boolean } = {}) {
  if (!environment) throw new Error('Missing DOM environment');
  const event = new environment.window.Event('keydown', {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, 'key', { value: key });
  Object.defineProperty(event, 'shiftKey', { value: Boolean(options.shiftKey) });
  Object.defineProperty(event, 'altKey', { value: false });
  Object.defineProperty(event, 'ctrlKey', { value: false });
  Object.defineProperty(event, 'metaKey', { value: false });
  const target = environment.document.activeElement ?? environment.document;
  target.dispatchEvent(event);
}

function assertAccessibleDialog(document: LinkedomDocument, dialog: HTMLElement, title: string) {
  const labelId = dialog.getAttribute('aria-labelledby');
  const descriptionId = dialog.getAttribute('aria-describedby');
  expect(labelId).toBeTruthy();
  expect(descriptionId).toBeTruthy();
  expect(document.getElementById(labelId ?? '')?.textContent?.trim()).toBe(title);
  expect(document.getElementById(descriptionId ?? '')?.textContent?.trim()).toBeTruthy();
  for (const button of Array.from(dialog.querySelectorAll('button'))) {
    const name = button.getAttribute('aria-label') ?? button.textContent?.trim();
    expect(name).toBeTruthy();
  }
  expect(dialog.querySelectorAll('[aria-hidden="true"] [tabindex="0"]')).toHaveLength(0);
}

async function openDetails(tab: 'models' | 'providers') {
  if (!environment) throw new Error('Missing DOM environment');
  if (tab === 'providers') {
    const tabTrigger = environment.container.querySelector(
      '[data-tab-trigger="providers"]'
    ) as HTMLButtonElement | null;
    if (!tabTrigger) throw new Error('Missing providers tab');
    await act(async () => {
      tabTrigger.click();
    });
  }
  const opener = environment.container.querySelector(
    tab === 'models' ? '[data-open-model]' : '[data-open-provider]'
  ) as HTMLButtonElement | null;
  if (!opener) throw new Error(`Missing ${tab} opener`);
  opener.focus();
  await act(async () => {
    opener.click();
  });
  await flushEffects();
  const dialog = environment.document.querySelector('[role="dialog"]') as HTMLElement | null;
  if (!dialog) throw new Error(`Missing ${tab} dialog`);
  return { opener, dialog };
}

describe('OrganizationProvidersAndModelsPage dialog focus restoration', () => {
  it.each([
    { tab: 'models' as const, title: 'Model' },
    { tab: 'providers' as const, title: 'Provider 0' },
  ])(
    'traps Tab in the $tab dialog and falls back to the page container when the opener unmounts',
    async ({ tab, title }) => {
      if (!environment) throw new Error('Missing DOM environment');
      const { opener, dialog } = await openDetails(tab);
      assertAccessibleDialog(environment.document, dialog, title);

      const pageContainer = environment.container.querySelector(
        '[tabindex="-1"]'
      ) as HTMLElement | null;
      if (!pageContainer) throw new Error('Missing page container');
      expect(pageContainer.className).toContain('flex');
      expect(pageContainer.className).toContain('flex-col');
      expect(pageContainer.className).toContain('gap-y-8');

      const tabbable = Array.from(
        dialog.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea')
      ).filter(element => !element.hasAttribute('disabled') && element.tabIndex >= 0);
      const first = tabbable[0];
      const last = tabbable[tabbable.length - 1];
      first.focus();
      await act(async () => {
        dispatchKey('Tab', { shiftKey: true });
      });
      expect(environment.activeElement()).toBe(last);
      await act(async () => {
        dispatchKey('Tab');
      });
      expect(environment.activeElement()).toBe(first);

      // Toggling Enabled while "Show enabled only" is active unmounts the row
      // that opened the dialog before the dialog closes.
      opener.remove();
      await act(async () => {
        dispatchKey('Escape');
      });
      await flushEffects();

      expect(environment.document.querySelector('[role="dialog"]')).toBeNull();
      expect(environment.activeElement()).toBe(pageContainer);
    }
  );

  it.each(['models', 'providers'] as const)(
    'restores focus to the connected %s opener on Escape',
    async tab => {
      if (!environment) throw new Error('Missing DOM environment');
      const { opener } = await openDetails(tab);

      await act(async () => {
        dispatchKey('Escape');
      });
      await flushEffects();

      expect(environment.document.querySelector('[role="dialog"]')).toBeNull();
      expect(environment.activeElement()).toBe(opener);
    }
  );
});
