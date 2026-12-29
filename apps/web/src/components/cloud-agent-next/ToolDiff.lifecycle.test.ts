import { createRequire } from 'node:module';
import React, { act, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DiffEditorProps, DiffOnMount } from '@monaco-editor/react';
import { cn } from '@/lib/utils';
import { ToolDiff } from './ToolDiff';
import { countLines, getUnifiedPatch } from './toolDiffUtils';
import type * as ReactModule from 'react';
import type * as UtilsModule from '@/lib/utils';
import type * as ToolDiffUtilsModule from './toolDiffUtils';

jest.mock('react', () => {
  const actual = jest.requireActual<typeof ReactModule>('react');
  return { ...actual, useMemo: jest.fn(actual.useMemo) };
});

jest.mock('@/lib/utils', () => {
  const actual = jest.requireActual<typeof UtilsModule>('@/lib/utils');
  return { ...actual, cn: jest.fn(actual.cn) };
});

jest.mock('./toolDiffUtils', () => {
  const actual = jest.requireActual<typeof ToolDiffUtilsModule>('./toolDiffUtils');
  return {
    ...actual,
    countLines: jest.fn(actual.countLines),
    getUnifiedPatch: jest.fn(actual.getUnifiedPatch),
  };
});

type DiffEditorInstance = Parameters<DiffOnMount>[0];
type DiffModel = NonNullable<ReturnType<DiffEditorInstance['getModel']>>;
type Resources = { editorDisposals: number; modelDisposals: number[] };

const resources: Resources[] = [];
const disposalErrors: string[] = [];
const renderedDiffProps: {
  options: DiffEditorProps['options'];
  original: DiffEditorProps['original'];
  modified: DiffEditorProps['modified'];
}[] = [];

function createDiffEditor(): DiffEditorInstance {
  const owned = { editorDisposals: 0, modelDisposals: [0, 0] };
  resources.push(owned);
  let attached: DiffModel | null = null;
  const createModel = (index: number) => ({
    dispose() {
      if (attached) disposalErrors.push('Model disposed before editor detachment');
      owned.modelDisposals[index]++;
    },
    isDisposed: () => owned.modelDisposals[index] > 0,
  });
  attached = {
    original: createModel(0) as DiffModel['original'],
    modified: createModel(1) as DiffModel['modified'],
  };
  const editor: Pick<DiffEditorInstance, 'getModel' | 'setModel' | 'dispose'> = {
    getModel: () => attached,
    setModel(model) {
      if (model !== null) throw new Error('The lifecycle fixture only supports detachment');
      attached = null;
    },
    dispose() {
      owned.editorDisposals++;
      attached = null;
    },
  };
  return editor as DiffEditorInstance;
}

jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: () =>
    function MockDiffEditor({
      onMount,
      options,
      original,
      modified,
      keepCurrentOriginalModel = false,
      keepCurrentModifiedModel = false,
    }: DiffEditorProps) {
      renderedDiffProps.push({ options, original, modified });
      const mount = React.useRef(onMount);
      React.useEffect(() => {
        const editor = createDiffEditor();
        mount.current?.(editor, {} as Parameters<DiffOnMount>[1]);
        return () => {
          const models = editor.getModel();
          if (!keepCurrentOriginalModel) models?.original.dispose();
          if (!keepCurrentModifiedModel) models?.modified.dispose();
          editor.dispose();
        };
      }, []);
      return React.createElement('div', {
        'data-monaco-diff': true,
        'data-original': original,
        'data-modified': modified,
      });
    },
}));

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (
    requireFromNext('linkedom') as {
      parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
    }
  ).parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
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
  if (!container) throw new Error('Lifecycle test root missing');
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function liveModels() {
  return resources.reduce(
    (total, owned) => total + owned.modelDisposals.filter(disposals => disposals === 0).length,
    0
  );
}

function expectDisposed() {
  expect(disposalErrors).toEqual([]);
  expect(liveModels()).toBe(0);
  for (const owned of resources) {
    expect(owned.editorDisposals).toBe(1);
    expect(owned.modelDisposals).toEqual([1, 1]);
  }
}

describe('ToolDiff mounted Monaco lifetime', () => {
  let root: Root | undefined;
  let container: HTMLElement;
  let cleanup: () => void;

  beforeEach(() => {
    resources.length = 0;
    disposalErrors.length = 0;
    renderedDiffProps.length = 0;
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup();
  });

  function render(props: React.ComponentProps<typeof ToolDiff> | null, strict: boolean) {
    act(() => {
      root?.render(
        React.createElement(
          strict ? React.StrictMode : React.Fragment,
          null,
          props ? React.createElement(ToolDiff, props) : null
        )
      );
    });
  }

  it.each([false, true])(
    'detaches and releases resources on close/reopen (StrictMode=%p)',
    strict => {
      for (let round = 0; round < 2; round++) {
        render({ original: 'Before', modified: 'After' }, strict);
        expect(liveModels()).toBe(2);
        expect(container.querySelectorAll('[data-monaco-diff]')).toHaveLength(1);
        render(null, strict);
        expectDisposed();
      }
      if (strict) expect(resources).toHaveLength(4);
    }
  );

  it.each([false, true])(
    'releases the Monaco branch when metadata replaces snippets without unmounting ToolDiff (StrictMode=%p)',
    strict => {
      const snippets = { original: 'Before', modified: 'After' };
      render(snippets, strict);
      expect(liveModels()).toBe(2);

      render(
        { ...snippets, patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-Before\n+After\n' },
        strict
      );
      expect(container.querySelector('[aria-label="Unified patch"]')).not.toBeNull();
      expect(container.querySelector('[data-monaco-diff]')).toBeNull();
      expectDisposed();

      render(snippets, strict);
      expect(liveModels()).toBe(2);
      render(null, strict);
      expectDisposed();
    }
  );

  it('skips unified patch work on unchanged updates and filePath-only changes without per-line cn calls', () => {
    const patch = ['--- src/a.ts', '+++ src/a.ts', '@@ -1 +1 @@', '-before', '+after', ''].join(
      '\n'
    );
    const mockUseMemo = jest.mocked(useMemo);
    const mockParse = jest.mocked(getUnifiedPatch);
    const mockCn = jest.mocked(cn);
    mockUseMemo.mockClear();
    mockParse.mockClear();
    mockCn.mockClear();

    render({ patch, filePath: '/workspace/src/a.ts' }, false);
    expect(
      container.querySelector('[aria-label="Unified patch for /workspace/src/a.ts"]')
    ).not.toBeNull();
    expect(container.querySelectorAll('pre span')).toHaveLength(6);
    expect(mockParse).toHaveBeenCalledTimes(1);
    expect(mockCn).not.toHaveBeenCalled();

    mockUseMemo.mockClear();
    mockParse.mockClear();
    render({ patch, filePath: '/workspace/src/a.ts' }, false);
    expect(mockUseMemo).not.toHaveBeenCalled();
    expect(mockParse).not.toHaveBeenCalled();

    render({ patch, filePath: '/workspace/src/renamed.ts' }, false);
    expect(
      container.querySelector('[aria-label="Unified patch for /workspace/src/renamed.ts"]')
    ).not.toBeNull();
    expect(mockUseMemo).toHaveBeenCalled();
    expect(mockParse).not.toHaveBeenCalled();
    expect(mockCn).not.toHaveBeenCalled();

    render({ patch: patch.replace('after', 'next'), filePath: '/workspace/src/renamed.ts' }, false);
    expect(mockParse).toHaveBeenCalledTimes(1);
    expect(container.querySelector('pre')?.textContent).toContain('+next');
    expect(mockCn).not.toHaveBeenCalled();
  });

  it('skips text scans and keeps editor options stable when only labels change', () => {
    const mockCountLines = jest.mocked(countLines);
    mockCountLines.mockClear();

    render(
      { original: 'one\ntwo', modified: 'one\nthree', filePath: '/workspace/src/a.ts' },
      false
    );
    expect(mockCountLines).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-monaco-diff]')?.getAttribute('data-original')).toBe(
      'one\ntwo'
    );
    expect(renderedDiffProps).toHaveLength(1);
    const firstRender = renderedDiffProps[0]!;
    expect(firstRender.options).toEqual({
      readOnly: true,
      renderSideBySide: false,
      renderMarginRevertIcon: false,
      renderGutterMenu: false,
      minimap: { enabled: false },
      lineNumbers: 'off',
      scrollBeyondLastLine: false,
      fontSize: 12,
      lineHeight: 18,
      folding: false,
      wordWrap: 'on',
      automaticLayout: true,
      padding: { top: 8, bottom: 8 },
      contextmenu: false,
      links: false,
      renderOverviewRuler: false,
      hideUnchangedRegions: {
        enabled: true,
        contextLineCount: 2,
        minimumLineCount: 3,
        revealLineCount: 10,
      },
      ignoreTrimWhitespace: false,
      diffAlgorithm: 'advanced',
      maxComputationTime: 1000,
    });

    mockCountLines.mockClear();
    render(
      {
        original: 'one\ntwo',
        modified: 'one\nthree',
        filePath: '/workspace/src/renamed.ts',
        textLabel: 'renamed.ts',
      },
      false
    );
    expect(mockCountLines).not.toHaveBeenCalled();
    expect(
      container.querySelector('[aria-label="Inline diff for /workspace/src/renamed.ts"]')
    ).not.toBeNull();
    expect(renderedDiffProps).toHaveLength(1);
    expect(renderedDiffProps[0]!.options).toBe(firstRender.options);

    render(
      {
        original: 'one\ntwo',
        modified: 'one\nfour',
        filePath: '/workspace/src/renamed.ts',
        textLabel: 'renamed.ts',
      },
      false
    );
    expect(mockCountLines).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-monaco-diff]')?.getAttribute('data-modified')).toBe(
      'one\nfour'
    );
    expect(renderedDiffProps).toHaveLength(2);
    expect(renderedDiffProps[1]!.options).toBe(firstRender.options);
  });

  it('does not scan text metrics for unified patch or missing text branches', () => {
    const mockCountLines = jest.mocked(countLines);
    mockCountLines.mockClear();

    render({ patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-a\n+b\n' }, false);
    expect(container.querySelector('[aria-label="Unified patch"]')).not.toBeNull();
    expect(mockCountLines).not.toHaveBeenCalled();

    render(
      { patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-a\n+b\n', filePath: '/a.ts' },
      false
    );
    expect(mockCountLines).not.toHaveBeenCalled();

    render({ original: 'one' }, false);
    expect(container.textContent).toContain('no usable patch or text');
    expect(mockCountLines).not.toHaveBeenCalled();
    expect(renderedDiffProps).toHaveLength(0);
  });
});
