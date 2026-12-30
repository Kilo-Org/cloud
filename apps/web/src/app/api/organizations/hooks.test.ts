const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn();
const mockUseQueryClient = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual<object>('@tanstack/react-query'),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
  useQueryClient: (...args: unknown[]) => mockUseQueryClient(...args),
}));
jest.mock('@/lib/trpc/utils', () => {
  const queryKey = (path: string[], input?: unknown) =>
    input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
  const proc = (path: string[]) => ({
    pathKey: () => [path],
    queryKey: (input?: unknown) => queryKey(path, input),
    queryOptions: (input?: unknown, options?: { enabled?: boolean; trpc?: unknown }) => ({
      queryKey: queryKey(path, input),
      ...options,
    }),
    mutationOptions: (options: unknown) => options,
  });
  return {
    useTRPC: () => ({
      organizations: {
        pathKey: () => [['organizations']],
        trialStatus: {
          queryOptions: (
            input: { organizationId: string },
            options: { enabled?: boolean; trpc?: unknown }
          ) => ({ queryKey: ['trialStatus', input], ...options }),
        },
        list: proc(['organizations', 'list']),
        listSidebar: proc(['organizations', 'listSidebar']),
        withMembers: proc(['organizations', 'withMembers']),
        members: {
          listPublic: proc(['organizations', 'members', 'listPublic']),
          update: proc(['organizations', 'members', 'update']),
        },
        getSummary: proc(['organizations', 'getSummary']),
        getPaymentSummary: proc(['organizations', 'getPaymentSummary']),
        settings: {
          listAvailableModels: proc(['organizations', 'settings', 'listAvailableModels']),
          getProvidersAndModelsSummary: proc([
            'organizations',
            'settings',
            'getProvidersAndModelsSummary',
          ]),
          updateDataCollection: proc(['organizations', 'settings', 'updateDataCollection']),
        },
      },
      models: {
        selectorList: proc(['models', 'selectorList']),
      },
    }),
  };
});

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as HooksModule from './hooks';
import {
  OrganizationTrialStatusHydratedSignal,
  OrganizationTrialStatusHydrationProvider,
} from '@/components/organizations/organization-trial-status-hydration';

const { useOrganizationTrial, useUpdateMemberRole, useUpdateOrganizationDataCollection } =
  createRequire(__filename)('./hooks') as typeof HooksModule;

(globalThis as typeof globalThis & { React?: typeof React }).React = React;

type LinkedomModule = {
  parseHTML(
    html: string,
    options?: { location?: URL }
  ): {
    window: Record<string, unknown> & {
      Event: typeof Event;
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
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('hydration test root missing');
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function enabledPassedToQuery(): boolean | undefined {
  const call = mockUseQuery.mock.calls.at(-1);
  if (!call) throw new Error('expected useQuery to be called');
  return (call[0] as { enabled?: boolean }).enabled;
}

function TrialProbe({ enabled }: { enabled?: boolean }) {
  useOrganizationTrial('org-1', enabled === undefined ? undefined : { enabled });
  return createElement('span', null, 'probe');
}

type MutationOptions = { onSuccess?: (...args: unknown[]) => unknown };

function readMutationOptions(useHook: () => unknown): MutationOptions {
  let result: unknown;
  function Harness() {
    result = useHook();
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  if (result === undefined) throw new Error('hook was not invoked');
  return result as MutationOptions;
}

describe('organization summary cache invalidation', () => {
  const mockInvalidateQueries = jest.fn((_options: unknown) => Promise.resolve());

  beforeEach(() => {
    mockUseMutation.mockReset();
    mockUseMutation.mockImplementation((options: unknown) => options);
    mockInvalidateQueries.mockClear();
    mockUseQueryClient.mockReturnValue({ invalidateQueries: mockInvalidateQueries });
  });

  it('invalidates both summary caches after updating data collection', async () => {
    const mutation = readMutationOptions(() => useUpdateOrganizationDataCollection());

    await mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: [
        ['organizations', 'withMembers'],
        { input: { organizationId: 'org-1' }, type: 'query' },
      ],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: [
        ['organizations', 'getSummary'],
        { input: { organizationId: 'org-1' }, type: 'query' },
      ],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: [
        ['organizations', 'getPaymentSummary'],
        { input: { organizationId: 'org-1' }, type: 'query' },
      ],
    });
  });
});

describe('organization member cache invalidation', () => {
  const mockInvalidateQueries = jest.fn((_options: unknown) => Promise.resolve());

  beforeEach(() => {
    mockUseMutation.mockReset();
    mockUseMutation.mockImplementation((options: unknown) => options);
    mockInvalidateQueries.mockClear();
    mockUseQueryClient.mockReturnValue({ invalidateQueries: mockInvalidateQueries });
  });

  it('invalidates the organization lists alongside member details', () => {
    const mutation = readMutationOptions(() => useUpdateMemberRole());

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: [
        ['organizations', 'withMembers'],
        { input: { organizationId: 'org-1' }, type: 'query' },
      ],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'list'], { type: 'query' }],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'listSidebar'], { type: 'query' }],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: [
        ['organizations', 'members', 'listPublic'],
        { input: { organizationId: 'org-1' }, type: 'query' },
      ],
    });
  });
});

describe('useOrganizationTrial hydration gate', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  it('keeps the query disabled until the streamed hydration signal mounts', async () => {
    mockUseQuery.mockReturnValue({ data: undefined, isError: false });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);

    await act(async () => {
      root?.render(
        createElement(OrganizationTrialStatusHydrationProvider, null, createElement(TrialProbe))
      );
    });
    expect(enabledPassedToQuery()).toBe(false);

    await act(async () => {
      root?.render(
        createElement(
          OrganizationTrialStatusHydrationProvider,
          null,
          createElement(TrialProbe),
          createElement(OrganizationTrialStatusHydratedSignal)
        )
      );
    });
    expect(enabledPassedToQuery()).toBe(true);
  });

  it('does not permit consumers to bypass the gate with an explicit opt-in', async () => {
    mockUseQuery.mockReturnValue({ data: undefined, isError: false });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);

    await act(async () => {
      root?.render(
        createElement(
          OrganizationTrialStatusHydrationProvider,
          null,
          createElement(TrialProbe, { enabled: true })
        )
      );
    });
    expect(enabledPassedToQuery()).toBe(false);
  });

  it('defaults to enabled without a provider and honors explicit opt-out', async () => {
    mockUseQuery.mockReturnValue({ data: undefined, isError: false });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);

    await act(async () => {
      root?.render(createElement(TrialProbe));
    });
    expect(enabledPassedToQuery()).toBe(true);

    await act(async () => {
      root?.render(createElement(TrialProbe, { enabled: false }));
    });
    expect(enabledPassedToQuery()).toBe(false);
  });
});
