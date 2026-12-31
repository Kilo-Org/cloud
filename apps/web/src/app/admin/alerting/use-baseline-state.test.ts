import { afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AlertingBaseline, BaselineEntry } from './types';
import {
  baselineStateReducer,
  type BaselinesByModel,
  type BaselineAction,
} from './use-baseline-state';
import type { useBaselineState as UseBaselineState } from './use-baseline-state';
import { BaselineCell } from './BaselineCell';
import { AlertingTable } from './AlertingTable';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type TestBaseline = { value: number };

function apply(state: BaselinesByModel<TestBaseline>, ...actions: BaselineAction<TestBaseline>[]) {
  return actions.reduce(
    (current, action) => baselineStateReducer<TestBaseline>(current, action),
    state
  );
}

describe('baselineStateReducer', () => {
  it('stores loading, ready, and error entries atomically per model', () => {
    const loading = apply({}, { type: 'setLoading', modelId: 'm1' });
    expect(loading).toEqual({ m1: { status: 'loading' } });

    const ready = apply(loading, { type: 'setBaseline', modelId: 'm1', baseline: { value: 3 } });
    expect(ready).toEqual({ m1: { status: 'ready', baseline: { value: 3 } } });

    const empty = apply(ready, { type: 'setBaseline', modelId: 'm1', baseline: null });
    expect(empty).toEqual({ m1: { status: 'ready', baseline: null } });
  });

  it('replaces a ready baseline when transitioning to error', () => {
    const state = apply(
      {},
      { type: 'setBaseline', modelId: 'm1', baseline: { value: 3 } },
      { type: 'setError', modelId: 'm1', message: 'boom' }
    );

    expect(state).toEqual({ m1: { status: 'error', message: 'boom' } });
    expect(state.m1).not.toHaveProperty('baseline');
  });

  it('replaces a ready null baseline when transitioning to error', () => {
    const state = apply(
      {},
      { type: 'setBaseline', modelId: 'm1', baseline: null },
      { type: 'setError', modelId: 'm1', message: 'boom' }
    );

    expect(state).toEqual({ m1: { status: 'error', message: 'boom' } });
    expect(state.m1).not.toHaveProperty('baseline');
  });

  it('replaces a ready baseline when transitioning to loading', () => {
    const state = apply(
      {},
      { type: 'setBaseline', modelId: 'm1', baseline: { value: 3 } },
      { type: 'setLoading', modelId: 'm1' }
    );

    expect(state).toEqual({ m1: { status: 'loading' } });
  });

  it('preserves other models when transitioning a model to loading', () => {
    const state = apply(
      {
        m1: { status: 'ready', baseline: { value: 3 } },
        m2: { status: 'ready', baseline: null },
        m3: { status: 'error', message: 'boom' },
      },
      { type: 'setLoading', modelId: 'm1' }
    );

    expect(state).toEqual({
      m1: { status: 'loading' },
      m2: { status: 'ready', baseline: null },
      m3: { status: 'error', message: 'boom' },
    });
  });
});

function renderCell(entry: BaselineEntry<TestBaseline> | undefined): string {
  return renderToStaticMarkup(
    createElement(BaselineCell<TestBaseline>, {
      entry,
      renderBaseline: (baseline): ReactNode => `value:${baseline.value}`,
    })
  );
}

describe('BaselineCell', () => {
  it('renders status precedence consistently', () => {
    expect(renderCell(undefined)).toContain('Not loaded');
    expect(renderCell({ status: 'loading' })).toContain('Loading…');
    expect(renderCell({ status: 'error', message: 'boom' })).toContain('Failed to load');
    expect(renderCell({ status: 'ready', baseline: null })).toContain('No data');
    expect(renderCell({ status: 'ready', baseline: { value: 7 } })).toContain('value:7');
  });
});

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
  it('replaces a ready baseline when a reload fails', () => {
    const hook = mountHook();
    expect(hook.current().baselines['model-a']).toBeUndefined();

    act(() => hook.current().setLoading('model-a'));
    expect(hook.current().baselines['model-a']).toEqual({ status: 'loading' });

    act(() => hook.current().setBaseline('model-a', BASELINE));
    expect(hook.current().baselines['model-a']).toEqual({
      status: 'ready',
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
      status: 'ready',
      baseline: BASELINE,
    });
  });

  it('replaces a no-data result with an error and keeps models isolated', () => {
    const hook = mountHook();
    act(() => hook.current().setBaseline('model-a', null));
    act(() => hook.current().setBaseline('model-b', BASELINE));

    expect(hook.current().baselines['model-a']).toEqual({
      status: 'ready',
      baseline: null,
    });

    act(() => hook.current().setError('model-a', 'reload failed'));

    expect(hook.current().baselines['model-a']).toEqual({
      status: 'error',
      message: 'reload failed',
    });
    expect(hook.current().baselines['model-b']).toEqual({
      status: 'ready',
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
    expect(renderBaselines({ 'model-a': { status: 'ready', baseline: null } })).toContain(
      'No data'
    );
    const rendered = renderBaselines({
      'model-a': { status: 'ready', baseline: BASELINE },
    });
    expect(rendered).toContain('3d:');
    expect(rendered).not.toContain('Failed to load');
  });

  it('disables baseline actions while loading', () => {
    const html = renderBaselines({ 'model-a': { status: 'loading' } });
    expect(html).toContain('Loading...');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Loading\.\.\.<\/button>/);
  });

  it('exposes unique accessible names for row switches and threshold inputs', () => {
    const html = renderToStaticMarkup(
      createElement(AlertingTable, {
        configs: [{ model: 'model-a' }, { model: 'model-b' }],
        drafts: {
          'model-a': {
            enabled: true,
            errorRatePercent: '2.5',
            minRequestsPerWindow: '10',
          },
          'model-b': {
            enabled: false,
            errorRatePercent: '4',
            minRequestsPerWindow: '20',
          },
        },
        baselines: {},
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
    const requireFromHere = createRequire(__filename);
    let linkedom: LinkedomModule;
    try {
      linkedom = requireFromHere('linkedom') as LinkedomModule;
    } catch {
      linkedom = requireFromHere(
        '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
      ) as LinkedomModule;
    }
    const { document } = linkedom.parseHTML(`<!doctype html><html><body>${html}</body></html>`);

    const switches = Array.from(document.querySelectorAll('button[role="switch"]'));
    expect(switches.map(element => element.getAttribute('aria-label'))).toEqual([
      'Enable alerting for model-a',
      'Enable alerting for model-b',
    ]);
    expect(switches.map(element => element.getAttribute('aria-checked'))).toEqual([
      'true',
      'false',
    ]);
    expect(switches.every(element => element.getAttribute('tabindex') !== '-1')).toBe(true);

    const inputs = Array.from(document.querySelectorAll('input[type="number"]'));
    const labels = inputs.map(element => element.getAttribute('aria-label'));
    expect(labels).toEqual([
      'Error rate (%) for model-a',
      'Min requests for model-a',
      'Error rate (%) for model-b',
      'Min requests for model-b',
    ]);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels.every(label => Boolean(label))).toBe(true);
    expect(inputs.every(element => element.getAttribute('tabindex') !== '-1')).toBe(true);
    expect(switches.map(element => element.getAttribute('aria-label')).every(Boolean)).toBe(true);
    expect(new Set(switches.map(element => element.getAttribute('aria-label'))).size).toBe(
      switches.length
    );
  });
});
