import { afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { useModelDrafts as UseModelDrafts } from './use-model-drafts';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type TestConfig = { model: string; threshold: number; label?: string };
type TestDraft = { threshold: string; label?: string };

function toDraft(config: TestConfig): TestDraft {
  return config.label === undefined
    ? { threshold: String(config.threshold) }
    : { threshold: String(config.threshold), label: config.label };
}

function createDefaultDraft(): TestDraft {
  return { threshold: '100' };
}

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

let useModelDrafts: typeof UseModelDrafts;

type HookResult = ReturnType<typeof UseModelDrafts<TestConfig, TestDraft>>;

let mounted: { root?: Root; cleanup: () => void } | undefined;

afterEach(() => {
  if (mounted?.root) act(() => mounted?.root?.unmount());
  mounted?.cleanup();
  mounted = undefined;
});

function mountHook(initialConfigs: TestConfig[] | null | undefined): {
  current: () => HookResult;
  setConfigs: (configs: TestConfig[] | null | undefined) => void;
} {
  const dom = installDom();
  const entry: { root?: Root; cleanup: () => void } = { cleanup: dom.cleanup };
  mounted = entry;
  let result: HookResult | undefined;

  function Harness({ configs }: { configs: TestConfig[] | null | undefined }) {
    result = useModelDrafts<TestConfig, TestDraft>({
      configs,
      toDraft,
      createDefaultDraft,
    });
    return null;
  }

  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(Harness, { configs: initialConfigs }));
  });

  return {
    current: () => {
      if (!result) throw new Error('hook did not render');
      return result;
    },
    setConfigs: configs => {
      act(() => {
        entry.root?.render(createElement(Harness, { configs }));
      });
    },
  };
}

beforeAll(async () => {
  ({ useModelDrafts } = await import('./use-model-drafts'));
});

describe('useModelDrafts', () => {
  it('derives clean drafts from the latest server configs on refetch', () => {
    const hook = mountHook([{ model: 'model-a', threshold: 100 }]);
    expect(hook.current().drafts['model-a']).toEqual({ threshold: '100' });
    expect(hook.current().isDirty('model-a')).toBe(false);

    hook.setConfigs([{ model: 'model-a', threshold: 250 }]);

    expect(hook.current().drafts['model-a']).toEqual({ threshold: '250' });
    expect(hook.current().isDirty('model-a')).toBe(false);
  });

  it('preserves dirty edits while resyncing clean models on refetch', () => {
    const hook = mountHook([
      { model: 'model-a', threshold: 100 },
      { model: 'model-b', threshold: 200 },
    ]);

    act(() => hook.current().updateDraft('model-a', { threshold: '999' }));
    expect(hook.current().isDirty('model-a')).toBe(true);
    expect(hook.current().isDirty('model-b')).toBe(false);

    hook.setConfigs([
      { model: 'model-a', threshold: 150 },
      { model: 'model-b', threshold: 300 },
    ]);

    expect(hook.current().drafts['model-a']).toEqual({ threshold: '999' });
    expect(hook.current().drafts['model-b']).toEqual({ threshold: '300' });
    expect(hook.current().isDirty('model-a')).toBe(true);
    expect(hook.current().isDirty('model-b')).toBe(false);
  });

  it('excludes removed models and prunes their dirty overrides when re-added', () => {
    const hook = mountHook([
      { model: 'model-a', threshold: 100 },
      { model: 'model-b', threshold: 200 },
    ]);
    act(() => hook.current().updateDraft('model-b', { threshold: '999' }));

    hook.setConfigs([{ model: 'model-a', threshold: 100 }]);

    expect(hook.current().drafts['model-b']).toBeUndefined();
    expect(hook.current().isDirty('model-b')).toBe(false);

    hook.setConfigs([
      { model: 'model-a', threshold: 100 },
      { model: 'model-b', threshold: 400 },
    ]);

    expect(hook.current().drafts['model-b']).toEqual({ threshold: '400' });
    expect(hook.current().isDirty('model-b')).toBe(false);
  });

  it('clears dirty overrides with removeDraft and adds defaults with addDraft', () => {
    const hook = mountHook([{ model: 'model-a', threshold: 100 }]);

    act(() => hook.current().updateDraft('model-a', { threshold: '999' }));
    expect(hook.current().isDirty('model-a')).toBe(true);

    act(() => hook.current().removeDraft('model-a'));
    expect(hook.current().drafts['model-a']).toEqual({ threshold: '100' });
    expect(hook.current().isDirty('model-a')).toBe(false);

    act(() => hook.current().addDraft('model-b'));
    expect(hook.current().drafts['model-b']).toEqual({ threshold: '100' });
    expect(hook.current().isDirty('model-b')).toBe(false);
  });

  it('uses the latest clean draft when a stale updateDraft callback runs after a refetch', () => {
    const hook = mountHook([{ model: 'model-a', threshold: 100, label: 'old' }]);
    const staleUpdateDraft = hook.current().updateDraft;

    hook.setConfigs([{ model: 'model-a', threshold: 100, label: 'new' }]);

    act(() => staleUpdateDraft('model-a', { threshold: '999' }));

    expect(hook.current().drafts['model-a']).toEqual({ threshold: '999', label: 'new' });
    expect(hook.current().isDirty('model-a')).toBe(true);
  });

  it('treats model ids matching Object.prototype keys as ordinary own keys', () => {
    const hook = mountHook([
      { model: 'constructor', threshold: 100 },
      { model: '__proto__', threshold: 200 },
    ]);

    expect(hook.current().isDirty('constructor')).toBe(false);
    expect(hook.current().isDirty('__proto__')).toBe(false);
    expect(Object.hasOwn(hook.current().drafts, 'constructor')).toBe(true);
    expect(Object.hasOwn(hook.current().drafts, '__proto__')).toBe(true);
    expect(hook.current().drafts['constructor']).toEqual({ threshold: '100' });
    expect(hook.current().drafts['__proto__']).toEqual({ threshold: '200' });

    act(() => hook.current().updateDraft('constructor', { threshold: '999' }));
    expect(hook.current().isDirty('constructor')).toBe(true);
    expect(hook.current().drafts['constructor']).toEqual({ threshold: '999' });
  });

  it('keeps pending added drafts across unrelated refetches and replaces them when configs arrive', () => {
    const hook = mountHook([{ model: 'model-a', threshold: 100 }]);

    act(() => hook.current().addDraft('model-b'));
    expect(hook.current().drafts['model-b']).toEqual({ threshold: '100' });

    hook.setConfigs([{ model: 'model-a', threshold: 150 }]);
    expect(hook.current().drafts['model-a']).toEqual({ threshold: '150' });
    expect(hook.current().drafts['model-b']).toEqual({ threshold: '100' });

    hook.setConfigs([
      { model: 'model-a', threshold: 150 },
      { model: 'model-b', threshold: 300 },
    ]);
    expect(hook.current().drafts['model-b']).toEqual({ threshold: '300' });
    expect(hook.current().isDirty('model-b')).toBe(false);
  });
});
