import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import type { AlertingContent as AlertingContentComponent } from './AlertingContent';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type MockConfig = {
  model: string;
  enabled: boolean;
  errorRateSlo: number;
  minRequestsPerWindow: number;
};

type MockDraft = {
  enabled: boolean;
  errorRatePercent: string;
  minRequestsPerWindow: string;
};

let mockConfigs: MockConfig[] = [];
let mockDrafts: Record<string, MockDraft> = {};
const mockMutateAsync = jest.fn<(input: unknown) => Promise<undefined>>(() =>
  Promise.resolve(undefined)
);
const mockRemoveDraft = jest.fn((_modelId: string) => {});
const mockIsDirty = jest.fn((_modelId: string) => false);

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/app/admin/api/alerting/hooks', () => ({
  useAlertingConfigs: () => ({ data: { configs: mockConfigs } }),
  useUpdateAlertingConfig: () => ({ mutateAsync: mockMutateAsync }),
  useAlertingBaseline: () => ({ mutateAsync: jest.fn() }),
  useDeleteAlertingConfig: () => ({ mutateAsync: jest.fn() }),
}));

const mockUseAddModelSearch = jest.fn((_search: string, _enabled?: boolean) => ({
  models: [],
  isLoading: false,
  error: null,
}));

jest.mock('@/app/admin/alerting/use-add-model-search', () => ({
  useAddModelSearch: (search: string, enabled?: boolean) => mockUseAddModelSearch(search, enabled),
}));

jest.mock('@/app/admin/alerting/use-alerting-model-drafts', () => ({
  useAlertingModelDrafts: () => ({
    drafts: mockDrafts,
    updateDraft: jest.fn(),
    addDraft: jest.fn(),
    removeDraft: mockRemoveDraft,
    isDirty: mockIsDirty,
  }),
}));

jest.mock('@/app/admin/alerting/use-baseline-state', () => ({
  useBaselineState: () => ({
    baselines: {},
    setLoading: jest.fn(),
    setBaseline: jest.fn(),
    setError: jest.fn(),
  }),
}));

jest.mock('@/app/admin/alerting/AddModelDialog', () => ({
  AddModelDialog: () => null,
}));

jest.mock('@/app/admin/alerting/AlertingTable', () => ({
  AlertingTable: () => null,
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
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
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

let AlertingContent: typeof AlertingContentComponent;

beforeAll(async () => {
  ({ AlertingContent } = await import('./AlertingContent'));
});

beforeEach(() => {
  mockConfigs = [];
  mockDrafts = {};
  mockMutateAsync.mockClear();
  mockRemoveDraft.mockClear();
  mockIsDirty.mockReset();
  mockIsDirty.mockImplementation(() => false);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('AlertingContent', () => {
  it('exposes an accessible name on the model search input', () => {
    const html = renderToStaticMarkup(React.createElement(AlertingContent));
    const searchInput = html.match(
      /<input[^>]*placeholder="Search by name or OpenRouter ID\.\.\."[^>]*>/
    )?.[0];

    expect(searchInput).toBeDefined();
    expect(searchInput).toContain('aria-label="Search models"');
  });

  it('keeps the model catalog query disabled until the add dialog opens', () => {
    mockUseAddModelSearch.mockClear();
    renderToStaticMarkup(React.createElement(AlertingContent));
    expect(mockUseAddModelSearch).toHaveBeenCalledWith('', false);
  });

  it('only submits dirty models and clears their dirty overrides', async () => {
    mockConfigs = [
      { model: 'clean', enabled: false, errorRateSlo: 0.99, minRequestsPerWindow: 100 },
      { model: 'dirty', enabled: true, errorRateSlo: 0.98, minRequestsPerWindow: 50 },
    ];
    mockDrafts = {
      clean: { enabled: false, errorRatePercent: '1.00', minRequestsPerWindow: '100' },
      dirty: { enabled: true, errorRatePercent: '2.00', minRequestsPerWindow: '75' },
    };
    mockIsDirty.mockImplementation(modelId => modelId === 'dirty');

    const { container, cleanup } = installDom();
    let root: Root | undefined;
    try {
      await act(async () => {
        root = createRoot(container);
        root.render(createElement(AlertingContent));
      });

      const saveButton = Array.from(container.querySelectorAll('button')).find(button =>
        (button.textContent ?? '').includes('Save all')
      );
      expect(saveButton).toBeDefined();

      await act(async () => {
        saveButton?.click();
        await Promise.resolve();
      });

      expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      expect(mockMutateAsync).toHaveBeenCalledWith({
        model: 'dirty',
        enabled: true,
        errorRateSlo: 0.98,
        minRequestsPerWindow: 75,
      });
      expect(mockRemoveDraft).toHaveBeenCalledTimes(1);
      expect(mockRemoveDraft).toHaveBeenCalledWith('dirty');
      expect(mockRemoveDraft).not.toHaveBeenCalledWith('clean');
    } finally {
      if (root) act(() => root?.unmount());
      cleanup();
    }
  });
});
