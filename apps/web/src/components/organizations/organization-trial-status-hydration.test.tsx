import { afterEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  OrganizationTrialStatusHydratedSignal,
  OrganizationTrialStatusHydrationProvider,
  useOrganizationTrialStatusHydrated,
} from './organization-trial-status-hydration';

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

describe('organization trial status hydration gate', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  it('keeps the trial query disabled until the streamed hydration signal mounts', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);

    function Probe() {
      const hydrated = useOrganizationTrialStatusHydrated();
      return createElement('span', { 'data-hydrated': String(hydrated) }, 'probe');
    }

    await act(async () => {
      root?.render(
        createElement(OrganizationTrialStatusHydrationProvider, null, createElement(Probe))
      );
    });
    expect(dom.container.innerHTML).toContain('data-hydrated="false"');

    await act(async () => {
      root?.render(
        createElement(
          OrganizationTrialStatusHydrationProvider,
          null,
          createElement(Probe),
          createElement(OrganizationTrialStatusHydratedSignal)
        )
      );
    });
    expect(dom.container.innerHTML).toContain('data-hydrated="true"');
  });

  it('defaults to enabled when no hydration provider is present', () => {
    function Probe() {
      const hydrated = useOrganizationTrialStatusHydrated();
      return createElement('span', { 'data-hydrated': String(hydrated) }, 'probe');
    }

    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);

    act(() => {
      root?.render(createElement(Probe));
    });

    expect(dom.container.innerHTML).toContain('data-hydrated="true"');
  });
});
