import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type {
  AutoRoutingModeResponse,
  CustomRouterSummary,
} from '@kilocode/auto-routing-contracts';

// Jest compiles JSX with the classic runtime, which needs React in scope.
globalThis.React = React;

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const MODE_RESPONSE: AutoRoutingModeResponse = {
  ownerType: 'org',
  ownerId: ORG_ID,
  mode: 'cheapest',
  configuredMode: 'cheapest',
  defaultMode: 'cost_per_accuracy',
};

const mockRefresh = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockDelete = jest.fn<(...args: unknown[]) => Promise<{ ok: boolean }>>();
const mockUpdateMode = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockInvalidatedQueryKeys: unknown[] = [];
const mockUseModelSelectorList = jest.fn();
const mockUseModelAliasTargets =
  jest.fn<(...args: unknown[]) => { data: Array<{ id: string; alias_target: string }> }>();
const mockAliasTargets: { data: Array<{ id: string; alias_target: string }> } = {
  data: [],
};

jest.mock('./actions', () => ({
  refreshOrganizationCustomRouters: (...args: unknown[]) => mockRefresh(...args),
  deleteOrganizationCustomRouter: (...args: unknown[]) => mockDelete(...args),
  updateOrganizationAutoRoutingMode: (...args: unknown[]) => mockUpdateMode(...args),
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (...args: unknown[]) => mockUseModelSelectorList(...args),
  useModelAliasTargets: (...args: unknown[]) => mockUseModelAliasTargets(...args),
}));

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    invalidateQueries: jest.fn((filters: { queryKey?: unknown }) => {
      mockInvalidatedQueryKeys.push(filters.queryKey);
      return Promise.resolve();
    }),
  }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    models: { selectorList: { pathKey: () => ['models', 'selector-list'] } },
  }),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'DocumentFragment',
    'Event',
    'ResizeObserver',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  // Radix Select portals its closed content into `new DocumentFragment()`, and
  // linkedom exposes DocumentFragment only as an illegal `new` facade.
  const DocumentFragment = function DocumentFragment() {
    return document.createDocumentFragment();
  };
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    DocumentFragment,
    Event: window.Event,
    ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    window,
    document,
    container,
    cleanup: () => {
      for (const [name, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

function defaultEntry(): CustomRouterSummary['entries'][number] {
  return {
    key: 'gateway:vendor/a',
    entry: { kind: 'gateway', model: 'vendor/a' },
    needsClientEval: false,
    variants: [{ variant: null, status: 'ready', failureReason: null, linked: false }],
  };
}

function routerWith(
  id: string,
  slug: string,
  entries: CustomRouterSummary['entries'] = [defaultEntry()]
): CustomRouterSummary {
  return {
    id,
    scope: 'org',
    slug,
    name: `Router ${slug}`,
    modelId: `kilo-auto/custom/org/${slug}`,
    baseRouter: 'efficient',
    mode: 'cost_per_accuracy',
    defaultEntryKey: entries[0]?.key ?? 'gateway:vendor/a',
    canEdit: true,
    entries,
  };
}

async function renderPanel(routers: CustomRouterSummary[]) {
  const dom = installDom();
  const [{ createRoot }, panel] = await Promise.all([
    import('react-dom/client'),
    import('./auto-routing-panel'),
  ]);
  const root = createRoot(dom.container);
  await act(async () => {
    root.render(
      createElement(panel.AutoRoutingPanel, {
        organizationId: ORG_ID,
        initialMode: MODE_RESPONSE,
        initialRouters: { routers, canCreate: false },
        initialCanEdit: true,
      })
    );
    await Promise.resolve();
  });
  return {
    dom,
    root,
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
}

async function click(dom: ReturnType<typeof installDom>, element: Element | null | undefined) {
  if (!element) throw new Error('Missing element');
  await act(async () => {
    element.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    for (let index = 0; index < 4; index += 1) await Promise.resolve();
  });
}

function buttonByText(container: Element, text: string) {
  return Array.from(container.querySelectorAll('button')).find(button =>
    button.textContent?.includes(text)
  );
}

function deleteButton(container: Element) {
  return container.querySelector('button[aria-label="Delete"]');
}

function isDisabled(element: Element | null | undefined): boolean {
  if (!element) return false;
  return element.hasAttribute('disabled') || Reflect.get(element, 'disabled') === true;
}

let cleanupDom: (() => void) | undefined;

beforeEach(() => {
  mockRefresh.mockReset();
  mockDelete.mockReset();
  mockUpdateMode.mockReset();
  mockInvalidatedQueryKeys.length = 0;
  mockUseModelSelectorList.mockReset();
  mockUseModelAliasTargets.mockReset();
  mockUseModelAliasTargets.mockReturnValue(mockAliasTargets);
  mockAliasTargets.data = [];
});

afterEach(() => {
  cleanupDom?.();
  cleanupDom = undefined;
});

describe('AutoRoutingPanel', () => {
  it('shows alias target warnings using the global alias target lookup', async () => {
    const aliasRouter = routerWith('00000000-0000-4000-8000-000000000011', 'alias-router', [
      {
        key: 'gateway:~vendor/model-latest',
        entry: { kind: 'gateway', model: '~vendor/model-latest' },
        needsClientEval: false,
        servingPin: { model: 'vendor/model-2', pinnedAt: '2026-11-19T00:00:00.000Z' },
        variants: [
          {
            variant: null,
            status: 'ready',
            failureReason: null,
            linked: false,
            servingModel: 'vendor/model-2',
          },
        ],
      },
    ]);
    mockAliasTargets.data = [{ id: '~vendor/model-latest', alias_target: 'vendor/model-3' }];

    const rendered = await renderPanel([aliasRouter]);
    cleanupDom = rendered.cleanup;

    expect(mockUseModelAliasTargets).toHaveBeenCalledWith(true);
    expect(mockUseModelSelectorList).not.toHaveBeenCalled();
    expect(rendered.dom.container.textContent).toContain('Active on old target');
    expect(rendered.dom.container.textContent).toContain('now resolves to vendor/model-3');
    expect(rendered.dom.container.textContent).toContain('Serving vendor/model-2');
  });

  it('shows the client eval notice and invalidates the model selector list after delete', async () => {
    const router = routerWith('00000000-0000-4000-8000-000000000015', 'client-eval', [
      {
        key: 'client:vendor/a',
        entry: {
          kind: 'client',
          provider: 'local',
          model: 'vendor/a',
          variants: [],
          capabilities: {
            contextLength: null,
            inputModalities: ['text'],
            toolCall: false,
            reasoning: false,
          },
          pricing: null,
        },
        needsClientEval: true,
        variants: [{ variant: null, status: 'ready', failureReason: null, linked: false }],
      },
    ]);
    mockDelete.mockResolvedValueOnce({ ok: true });

    const rendered = await renderPanel([router]);
    cleanupDom = rendered.cleanup;

    expect(rendered.dom.container.textContent).toContain('Client eval needed');
    expect(rendered.dom.container.textContent).toContain(
      'kilo auto eval kilo-auto/custom/org/client-eval'
    );

    await click(rendered.dom, deleteButton(rendered.dom.container));
    await click(rendered.dom, buttonByText(rendered.dom.container, 'Delete router'));

    expect(mockInvalidatedQueryKeys).toContainEqual(['models', 'selector-list']);
  });

  it('ignores a refresh response that started before a delete', async () => {
    const router = routerWith('00000000-0000-4000-8000-000000000012', 'alpha');
    let settleRefresh: ((value: unknown) => void) | undefined;
    mockRefresh.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          settleRefresh = resolve;
        })
    );
    mockDelete.mockResolvedValueOnce({ ok: true });

    const rendered = await renderPanel([router]);
    cleanupDom = rendered.cleanup;

    await click(rendered.dom, buttonByText(rendered.dom.container, 'Refresh'));
    await click(rendered.dom, deleteButton(rendered.dom.container));
    await click(rendered.dom, buttonByText(rendered.dom.container, 'Delete router'));

    expect(rendered.dom.container.textContent).toContain(
      'No custom routers have been created for this organization.'
    );

    await act(async () => {
      settleRefresh?.({
        ok: true,
        routers: { routers: [router], canCreate: false },
        canEdit: true,
      });
      for (let index = 0; index < 4; index += 1) await Promise.resolve();
    });

    expect(rendered.dom.container.textContent).toContain(
      'No custom routers have been created for this organization.'
    );
    expect(rendered.dom.container.textContent).not.toContain('Router alpha');
    expect(isDisabled(buttonByText(rendered.dom.container, 'Refresh'))).toBe(false);
  });

  it('disables other row deletes and refresh while a delete is in flight', async () => {
    const first = routerWith('00000000-0000-4000-8000-000000000013', 'alpha');
    const second = routerWith('00000000-0000-4000-8000-000000000014', 'beta');
    let settleDelete: ((value: { ok: boolean }) => void) | undefined;
    mockDelete.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          settleDelete = resolve;
        })
    );

    const rendered = await renderPanel([first, second]);
    cleanupDom = rendered.cleanup;

    const deleteButtons = Array.from(
      rendered.dom.container.querySelectorAll('button[aria-label="Delete"]')
    );
    expect(deleteButtons).toHaveLength(2);
    await click(rendered.dom, deleteButtons[0]);
    await click(rendered.dom, deleteButtons[1]);

    const confirmButtons = Array.from(rendered.dom.container.querySelectorAll('button')).filter(
      button => button.textContent?.includes('Delete router')
    );
    expect(confirmButtons).toHaveLength(2);
    await click(rendered.dom, confirmButtons[0]);

    const remainingConfirm = buttonByText(rendered.dom.container, 'Delete router');
    expect(isDisabled(remainingConfirm)).toBe(true);
    expect(isDisabled(buttonByText(rendered.dom.container, 'Refresh'))).toBe(true);

    await act(async () => {
      settleDelete?.({ ok: true });
      for (let index = 0; index < 4; index += 1) await Promise.resolve();
    });
  });
});
