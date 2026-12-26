import { afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AlertingBaseline, BaselineEntry } from './types';
import type { useBaselineState as UseBaselineState } from './use-baseline-state';
import { AlertingTable } from './AlertingTable';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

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

let useBaselineState: typeof UseBaselineState;

type HookResult = ReturnType<typeof UseBaselineState>;

const BASELINE: AlertingBaseline = {
  model: 'anthropic/claude-3.5-sonnet',
  errorRate1d: 0.01,
  errorRate3d: 0.02,
  errorRate7d: 0.03,
  requests1d: 100,
  requests3d: 300,
  requests7d: 700,
};

let mounted: { root?: Root; cleanup: () => void } | undefined;

afterEach(() => {
  if (mounted?.root) act(() => mounted?.root?.unmount());
  mounted?.cleanup();
  mounted = undefined;
});

function mountHook(): { current: () => HookResult } {
  const dom = installDom();
  const entry: { root?: Root; cleanup: () => void } = { cleanup: dom.cleanup };
  mounted = entry;
  let result: HookResult | undefined;
  function Harness() {
    result = useBaselineState();
    return null;
  }
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(Harness));
  });
  return {
    current: () => {
      if (!result) throw new Error('hook did not render');
      return result;
    },
  };
}

beforeAll(async () => {
  ({ useBaselineState } = await import('./use-baseline-state'));
});

describe('useBaselineState', () => {
  it('replaces a loaded baseline when a reload fails', () => {
    const hook = mountHook();
    expect(hook.current().baselines['model-a']).toBeUndefined();

    act(() => hook.current().setLoading('model-a'));
    expect(hook.current().baselines['model-a']).toEqual({ status: 'loading' });

    act(() => hook.current().setBaseline('model-a', BASELINE));
    expect(hook.current().baselines['model-a']).toEqual({
      status: 'loaded',
      baseline: BASELINE,
    });

    act(() => hook.current().setLoading('model-a'));
    expect(hook.current().baselines['model-a']).toEqual({ status: 'loading' });

    act(() => hook.current().setError('model-a', 'boom'));
    expect(hook.current().baselines['model-a']).toEqual({
      status: 'error',
      message: 'boom',
    });

    act(() => hook.current().setBaseline('model-a', BASELINE));
    expect(hook.current().baselines['model-a']).toEqual({
      status: 'loaded',
      baseline: BASELINE,
    });
  });

  it('replaces a no-data result with an error and keeps models isolated', () => {
    const hook = mountHook();
    act(() => hook.current().setBaseline('model-a', null));
    act(() => hook.current().setBaseline('model-b', BASELINE));

    expect(hook.current().baselines['model-a']).toEqual({
      status: 'loaded',
      baseline: null,
    });

    act(() => hook.current().setError('model-a', 'reload failed'));

    expect(hook.current().baselines['model-a']).toEqual({
      status: 'error',
      message: 'reload failed',
    });
    expect(hook.current().baselines['model-b']).toEqual({
      status: 'loaded',
      baseline: BASELINE,
    });
  });
});

describe('AlertingTable baseline rendering', () => {
  const noop = () => {};

  function renderBaselines(baselines: Record<string, BaselineEntry<AlertingBaseline>>) {
    return renderToStaticMarkup(
      createElement(AlertingTable, {
        configs: [{ model: 'model-a' }],
        drafts: {},
        baselines,
        savingAll: false,
        deletingModelId: null,
        onToggleEnabled: noop,
        onErrorRateChange: noop,
        onMinRequestsChange: noop,
        onLoadBaseline: noop,
        onSuggestDefaults: noop,
        onDelete: noop,
      })
    );
  }

  it('renders every baseline entry state from the discriminant', () => {
    expect(renderBaselines({})).toContain('Not loaded');
    expect(renderBaselines({ 'model-a': { status: 'loading' } })).toContain('Loading…');
    expect(renderBaselines({ 'model-a': { status: 'error', message: 'boom' } })).toContain(
      'Failed to load'
    );
    expect(renderBaselines({ 'model-a': { status: 'loaded', baseline: null } })).toContain(
      'No data'
    );
    const loaded = renderBaselines({
      'model-a': { status: 'loaded', baseline: BASELINE },
    });
    expect(loaded).toContain('3d:');
    expect(loaded).not.toContain('Failed to load');
  });

  it('disables baseline actions while loading', () => {
    const html = renderBaselines({ 'model-a': { status: 'loading' } });
    expect(html).toContain('Loading...');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Loading\.\.\.<\/button>/);
  });
});
