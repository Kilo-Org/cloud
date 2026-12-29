const mockUseQuery = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual<object>('@tanstack/react-query'),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: jest.fn(),
  useQueryClient: jest.fn(),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      trialStatus: {
        queryOptions: (
          input: { organizationId: string },
          options: { enabled?: boolean; trpc?: unknown }
        ) => ({ queryKey: ['trialStatus', input], ...options }),
      },
    },
  }),
}));

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as HooksModule from './hooks';
import {
  OrganizationTrialStatusHydratedSignal,
  OrganizationTrialStatusHydrationProvider,
} from '@/components/organizations/organization-trial-status-hydration';

const { useOrganizationTrial } = createRequire(__filename)('./hooks') as typeof HooksModule;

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
