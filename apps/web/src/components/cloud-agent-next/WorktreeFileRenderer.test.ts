import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WorktreeFileRecord } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { WorktreeFileViewMode } from './workspace-tabs';
import type WorktreeFileRendererComponent from './WorktreeFileRenderer';
import type { resolveWorktreeFileViewMode as resolveWorktreeFileViewModeFn } from './worktree-file';

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis & {
    Event: typeof Event;
    HTMLElement: unknown;
    Element: unknown;
    Node: unknown;
  };
};

jest.mock('@/hooks/useLocalStorage', () => ({
  useLocalStorage: () => ['unified', jest.fn()],
}));

jest.mock(
  '@pierre/diffs',
  () => ({
    getFiletypeFromFileName: () => undefined,
    getHighlighterOptions: () => ({}),
    preloadHighlighter: async () => {},
  }),
  { virtual: true }
);

jest.mock(
  '@pierre/diffs/react',
  () => ({
    File: () => null,
    FileDiff: () => null,
  }),
  { virtual: true }
);

jest.mock('react-markdown', () => ({ __esModule: true, default: () => null }));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => {} }));

let WorktreeFileRenderer: typeof WorktreeFileRendererComponent;
let resolveWorktreeFileViewMode: typeof resolveWorktreeFileViewModeFn;

let dom: ReturnType<typeof installDom>;
let root: Root | null = null;

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of [
    'React',
    'IS_REACT_ACT_ENVIRONMENT',
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'self',
    'customElements',
  ]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  const replacements: Record<string, unknown> = {
    React,
    window,
    document,
    self: window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
    customElements: { get: () => undefined, define: () => {} },
  };
  for (const [name, value] of Object.entries(replacements)) {
    Object.defineProperty(globals, name, { value, configurable: true, writable: true });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

const file: WorktreeFileRecord = {
  schemaVersion: 1,
  revision: 3,
  path: 'src/example.ts',
  diff: { status: 'omitted', reason: 'capture_failed' },
  content: { status: 'available', source: 'current', text: 'first\nnew value\nlast\n' },
};

function mount(mode: WorktreeFileViewMode, modeChanges: string[]) {
  const container = dom.container.appendChild(dom.container.ownerDocument.createElement('div'));
  const mountedRoot = createRoot(container);
  root = mountedRoot;
  act(() =>
    mountedRoot.render(
      createElement(WorktreeFileRenderer, {
        file,
        mode,
        onModeChange: (nextMode: string) => modeChanges.push(nextMode),
      })
    )
  );
  return mountedRoot;
}

function unmount() {
  if (!root) return;
  act(() => root?.unmount());
  root = null;
}

beforeAll(async () => {
  dom = installDom();
  ({ default: WorktreeFileRenderer } = await import('./WorktreeFileRenderer'));
  ({ resolveWorktreeFileViewMode } = await import('./worktree-file'));
});

afterAll(() => {
  unmount();
  dom.cleanup();
});

describe('WorktreeFileRenderer view mode', () => {
  it('combines file permissions with expansion availability in a pure resolver', () => {
    expect(resolveWorktreeFileViewMode(file, 'expanded', true)).toBe('expanded');
    expect(resolveWorktreeFileViewMode(file, 'expanded', false)).toBe('diff');
    expect(resolveWorktreeFileViewMode(file, 'preview', true)).toBe('diff');
    const markdown: WorktreeFileRecord = { ...file, path: 'README.md' };
    expect(resolveWorktreeFileViewMode(markdown, 'preview', false)).toBe('preview');
    expect(
      resolveWorktreeFileViewMode(
        {
          ...markdown,
          content: { status: 'unavailable', reason: 'budget_exhausted' },
        },
        'preview',
        true
      )
    ).toBe('diff');
  });

  it('clamps inapplicable expanded and preview modes without notifying the owner', () => {
    const expandedChanges: string[] = [];
    mount('expanded', expandedChanges);
    unmount();
    expect(expandedChanges).toEqual([]);

    const previewChanges: string[] = [];
    mount('preview', previewChanges);
    unmount();
    expect(previewChanges).toEqual([]);
  });
});
