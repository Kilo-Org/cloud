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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  usePrivateProviderCatalogModelIds as UsePrivateProviderCatalogModelIds,
  PrivateProviderCatalogModelIds,
} from './usePrivateProviderCatalogModelIds';

let usePrivateProviderCatalogModelIds: typeof UsePrivateProviderCatalogModelIds;

type CatalogInput = { organizationId: string; modelIds: string[] };
type CatalogResult = PrivateProviderCatalogModelIds | null;

let mockRequests: CatalogInput[] = [];
let mockHandler: (input: CatalogInput) => string[] | Promise<string[]> = input => input.modelIds;
let mockLatest: CatalogResult = null;
let mockLatestBySlot: Record<string, CatalogResult> = {};

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    byok: {
      listPrivateProviderCatalogModelIds: {
        queryOptions: (input: CatalogInput) => ({
          queryKey: [['byok', 'listPrivateProviderCatalogModelIds'], input],
          queryFn: async () => {
            mockRequests.push({ ...input, modelIds: [...input.modelIds] });
            return mockHandler(input);
          },
        }),
      },
    },
    models: {
      selectorList: { pathKey: () => [['models', 'selectorList']] },
    },
  }),
}));

function Probe(props: {
  organizationId: string;
  modelIds: string[];
  enabled: boolean;
  slot?: string;
}) {
  mockLatest = usePrivateProviderCatalogModelIds(
    props.organizationId,
    props.modelIds,
    props.enabled
  );
  mockLatestBySlot[props.slot ?? 'default'] = mockLatest;
  return null;
}

const domRestores: (() => void)[] = [];

afterAll(() => {
  for (const restore of domRestores.splice(0).reverse()) restore();
});

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (
    requireFromNext('linkedom') as {
      parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
    }
  ).parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, globals[name]);
    globals[name] = value;
  }
  domRestores.push(() => previous.forEach((value, name) => (globals[name] = value)));
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  return container;
}

function snapshotOf(result: CatalogResult) {
  return result
    ? {
        checked: [...result.checked].sort(),
        served: [...result.served].sort(),
      }
    : null;
}

function snapshot() {
  return snapshotOf(mockLatest);
}

describe('usePrivateProviderCatalogModelIds', () => {
  beforeAll(async () => {
    ({ usePrivateProviderCatalogModelIds } = await import('./usePrivateProviderCatalogModelIds'));
  });

  let root: Root | undefined;
  let queryClient: QueryClient | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    jest.useFakeTimers();
    mockRequests = [];
    mockLatest = null;
    mockLatestBySlot = {};
    mockHandler = input => input.modelIds;
    container = installDom();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    queryClient?.clear();
    queryClient = undefined;
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  async function render(props: { organizationId: string; modelIds: string[]; enabled: boolean }) {
    if (!root) root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient as QueryClient },
          createElement(Probe, props)
        )
      );
    });
  }

  async function advance(ms: number) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  }

  it('normalizes, debounces, and batches only ids without a fresh result', async () => {
    mockHandler = input => input.modelIds.filter(id => id === 'b');
    await render({
      organizationId: 'org-1',
      modelIds: [' b ', 'a', 'a', '', 'c'],
      enabled: true,
    });
    await advance(0);
    expect(mockRequests).toEqual([{ organizationId: 'org-1', modelIds: ['a', 'b', 'c'] }]);
    expect(snapshot()).toEqual({ checked: ['a', 'b', 'c'], served: ['b'] });

    await render({
      organizationId: 'org-1',
      modelIds: ['a', 'b', 'c', 'd'],
      enabled: true,
    });
    await advance(399);
    expect(mockRequests).toHaveLength(1);
    await advance(1);
    await advance(0);
    expect(mockRequests).toEqual([
      { organizationId: 'org-1', modelIds: ['a', 'b', 'c'] },
      { organizationId: 'org-1', modelIds: ['d'] },
    ]);
    expect(snapshot()).toEqual({ checked: ['a', 'b', 'c', 'd'], served: ['b'] });

    await render({
      organizationId: 'org-1',
      modelIds: ['d', 'c', 'b', 'a'],
      enabled: true,
    });
    await advance(400);
    await advance(0);
    expect(mockRequests).toHaveLength(2);
    expect(mockRequests.reduce((total, request) => total + request.modelIds.length, 0)).toBe(4);
  });

  it('keeps negative results checked but not served and returns null for empty lists', async () => {
    mockHandler = () => [];
    await render({ organizationId: 'org-1', modelIds: ['a', 'b'], enabled: true });
    await advance(0);
    expect(snapshot()).toEqual({ checked: ['a', 'b'], served: [] });

    await render({ organizationId: 'org-1', modelIds: [], enabled: true });
    await advance(400);
    await advance(0);
    expect(snapshot()).toBeNull();
    expect(mockRequests).toHaveLength(1);
  });

  it('reuses cached ids on removal and re-addition, then revalidates on expiry', async () => {
    mockHandler = input => input.modelIds.filter(id => id === 'b');
    await render({ organizationId: 'org-1', modelIds: ['a', 'b', 'c'], enabled: true });
    await advance(0);

    await render({ organizationId: 'org-1', modelIds: ['a', 'c'], enabled: true });
    await advance(400);
    await advance(0);
    expect(snapshot()).toEqual({ checked: ['a', 'c'], served: [] });
    expect(mockRequests).toHaveLength(1);

    await render({ organizationId: 'org-1', modelIds: ['a', 'b', 'c'], enabled: true });
    await advance(400);
    await advance(0);
    expect(snapshot()).toEqual({ checked: ['a', 'b', 'c'], served: ['b'] });
    expect(mockRequests).toHaveLength(1);

    await advance(5 * 60 * 1000);
    await advance(0);
    expect(mockRequests).toHaveLength(2);
    expect(mockRequests[1]).toEqual({
      organizationId: 'org-1',
      modelIds: ['a', 'b', 'c'],
    });
    expect(snapshot()).toEqual({ checked: ['a', 'b', 'c'], served: ['b'] });
  });

  it('does not record failed requests and retries their ids later', async () => {
    mockHandler = () => {
      throw new Error('Network request failed');
    };
    await render({ organizationId: 'org-1', modelIds: ['a'], enabled: true });
    await advance(0);
    expect(snapshot()).toBeNull();
    expect(mockRequests).toHaveLength(1);

    mockHandler = input => input.modelIds;
    await render({ organizationId: 'org-1', modelIds: ['a', 'b'], enabled: true });
    await advance(400);
    await advance(0);
    expect(mockRequests[1]).toEqual({ organizationId: 'org-1', modelIds: ['a', 'b'] });
    expect(snapshot()).toEqual({ checked: ['a', 'b'], served: ['a', 'b'] });
  });

  it('retries an unchanged batch after a failed request', async () => {
    let attempts = 0;
    mockHandler = input => {
      attempts += 1;
      if (attempts === 1) throw new Error('Network request failed');
      return input.modelIds;
    };
    await render({ organizationId: 'org-1', modelIds: ['a'], enabled: true });
    await advance(0);
    expect(mockRequests).toHaveLength(1);
    expect(snapshot()).toBeNull();

    await advance(2000);
    await advance(0);
    expect(mockRequests).toHaveLength(2);
    expect(snapshot()).toEqual({ checked: ['a'], served: ['a'] });
  });

  it('does not clear a sibling instance cache when another instance unmounts', async () => {
    mockHandler = input => input.modelIds;
    const renderInstances = async (slots: string[]) => {
      if (!root) root = createRoot(container);
      await act(async () => {
        root?.render(
          createElement(
            QueryClientProvider,
            { client: queryClient as QueryClient },
            createElement(
              'div',
              null,
              slots.map(slot =>
                createElement(Probe, {
                  key: slot,
                  slot,
                  organizationId: 'org-1',
                  modelIds: ['a', 'b'],
                  enabled: true,
                })
              )
            )
          )
        );
      });
    };

    await renderInstances(['manager', 'form']);
    await advance(0);
    expect(mockRequests).toHaveLength(2);
    expect(snapshotOf(mockLatestBySlot.manager)).toEqual({
      checked: ['a', 'b'],
      served: ['a', 'b'],
    });

    await renderInstances(['manager']);
    await advance(0);
    expect(mockRequests).toHaveLength(2);
    expect(snapshotOf(mockLatestBySlot.manager)).toEqual({
      checked: ['a', 'b'],
      served: ['a', 'b'],
    });
  });

  it('ignores a superseded response so it cannot contaminate a later result', async () => {
    let resolveFirst: ((value: string[]) => void) | undefined;
    mockHandler = input => {
      if (input.modelIds.includes('a') && mockRequests.length === 1) {
        return new Promise<string[]>(resolve => {
          resolveFirst = resolve;
        });
      }
      return [];
    };
    await render({ organizationId: 'org-1', modelIds: ['a'], enabled: true });
    await advance(0);
    expect(mockRequests).toEqual([{ organizationId: 'org-1', modelIds: ['a'] }]);

    await render({ organizationId: 'org-1', modelIds: ['b'], enabled: true });
    await advance(400);
    await advance(0);
    expect(mockRequests[1]).toEqual({ organizationId: 'org-1', modelIds: ['b'] });
    expect(snapshot()).toEqual({ checked: ['b'], served: [] });

    await act(async () => {
      resolveFirst?.(['a']);
      await Promise.resolve();
      await Promise.resolve();
    });
    await advance(0);
    expect(snapshot()).toEqual({ checked: ['b'], served: [] });

    await render({ organizationId: 'org-1', modelIds: ['a'], enabled: true });
    await advance(400);
    await advance(0);
    expect(mockRequests.map(request => request.modelIds)).toEqual([['a'], ['b'], ['a']]);
  });

  it('clears results on organization and disabled scope changes', async () => {
    let resolveOrgOne: ((value: string[]) => void) | undefined;
    mockHandler = input => {
      if (input.organizationId === 'org-1') {
        return new Promise<string[]>(resolve => {
          resolveOrgOne = resolve;
        });
      }
      return [];
    };
    await render({ organizationId: 'org-1', modelIds: ['a'], enabled: true });
    await advance(0);

    await render({ organizationId: 'org-2', modelIds: ['a'], enabled: true });
    await advance(0);
    expect(mockRequests[1]).toEqual({ organizationId: 'org-2', modelIds: ['a'] });
    expect(snapshot()).toEqual({ checked: ['a'], served: [] });

    await act(async () => {
      resolveOrgOne?.(['a']);
      await Promise.resolve();
      await Promise.resolve();
    });
    await advance(0);
    expect(snapshot()).toEqual({ checked: ['a'], served: [] });

    await render({ organizationId: 'org-2', modelIds: ['a'], enabled: false });
    await advance(0);
    expect(snapshot()).toBeNull();

    mockHandler = input => input.modelIds;
    await render({ organizationId: 'org-2', modelIds: ['a'], enabled: true });
    await advance(0);
    expect(mockRequests.map(request => request.organizationId)).toEqual([
      'org-1',
      'org-2',
      'org-2',
    ]);
    expect(snapshot()).toEqual({ checked: ['a'], served: ['a'] });
  });

  it('invalidates cached ids when the catalog or selector list query is invalidated', async () => {
    mockHandler = input => input.modelIds;
    await render({ organizationId: 'org-1', modelIds: ['a'], enabled: true });
    await advance(0);
    expect(mockRequests).toHaveLength(1);

    queryClient?.setQueryData([['models', 'selectorList']], { data: [] });
    await act(async () => {
      await queryClient?.invalidateQueries({ queryKey: [['models', 'selectorList']] });
    });
    await advance(0);
    expect(mockRequests).toHaveLength(2);
    expect(mockRequests[1]).toEqual({ organizationId: 'org-1', modelIds: ['a'] });

    await act(async () => {
      await queryClient?.invalidateQueries({
        queryKey: [['byok', 'listPrivateProviderCatalogModelIds']],
      });
    });
    await advance(0);
    expect(mockRequests).toHaveLength(3);
    expect(mockRequests[2]).toEqual({ organizationId: 'org-1', modelIds: ['a'] });
  });

  it('bounds the per-id cache and evicts old inactive entries', async () => {
    mockHandler = () => [];
    const firstBatch = Array.from(
      { length: 3000 },
      (_, index) => `a${String(index).padStart(4, '0')}`
    );
    await render({ organizationId: 'org-1', modelIds: firstBatch, enabled: true });
    await advance(0);
    expect(mockRequests).toHaveLength(1);

    await render({ organizationId: 'org-1', modelIds: [], enabled: true });
    await advance(400);
    await advance(0);

    const secondBatch = Array.from(
      { length: 3000 },
      (_, index) => `b${String(index).padStart(4, '0')}`
    );
    await render({ organizationId: 'org-1', modelIds: secondBatch, enabled: true });
    await advance(400);
    await advance(0);
    expect(mockRequests).toHaveLength(2);

    await render({ organizationId: 'org-1', modelIds: ['a0000'], enabled: true });
    await advance(400);
    await advance(0);
    expect(mockRequests).toHaveLength(3);
    expect(mockRequests[2]).toEqual({ organizationId: 'org-1', modelIds: ['a0000'] });

    await render({ organizationId: 'org-1', modelIds: ['a2000'], enabled: true });
    await advance(400);
    await advance(0);
    expect(mockRequests).toHaveLength(3);
  });
});
