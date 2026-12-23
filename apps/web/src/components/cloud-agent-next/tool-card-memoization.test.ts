import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DiffEditorProps } from '@monaco-editor/react';
import type * as NormalizeTerminalOutputModule from './normalize-terminal-output';
import type * as ToolDiffUtilsModule from './toolDiffUtils';
import type { ToolPart, ToolState } from './types';

const mockCounts = {
  shellRender: 0,
  normalize: 0,
  getUnifiedPatch: 0,
  readApplyPatchFiles: 0,
  readApplyPatchInputPaths: 0,
  sumFileChanges: 0,
  jsonParse: 0,
};

jest.mock('react-markdown', () =>
  process.getBuiltinModule('module').createRequire(__filename)('react-markdown')
);
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);
jest.mock('./ToolCardShell', () => ({
  ToolCardShell: (props: {
    title?: React.ReactNode;
    subtitle?: React.ReactNode;
    badge?: React.ReactNode;
    children?: React.ReactNode;
  }) => {
    mockCounts.shellRender++;
    return React.createElement(
      'div',
      { 'data-testid': 'shell' },
      props.title,
      props.subtitle,
      props.badge,
      props.children
    );
  },
}));
jest.mock('./normalize-terminal-output', () => {
  const actual = jest.requireActual<typeof NormalizeTerminalOutputModule>(
    './normalize-terminal-output'
  );
  return {
    normalizeTerminalOutput: (value: string) => {
      mockCounts.normalize++;
      return actual.normalizeTerminalOutput(value);
    },
  };
});
jest.mock('./toolDiffUtils', () => {
  const actual = jest.requireActual<typeof ToolDiffUtilsModule>('./toolDiffUtils');
  return {
    ...actual,
    getUnifiedPatch: (value: unknown) => {
      mockCounts.getUnifiedPatch++;
      return actual.getUnifiedPatch(value);
    },
    readApplyPatchFiles: (value: unknown) => {
      mockCounts.readApplyPatchFiles++;
      return actual.readApplyPatchFiles(value);
    },
    readApplyPatchInputPaths: (value: unknown) => {
      mockCounts.readApplyPatchInputPaths++;
      return actual.readApplyPatchInputPaths(value);
    },
    sumFileChanges: (files: Parameters<typeof actual.sumFileChanges>[0]) => {
      mockCounts.sumFileChanges++;
      return actual.sumFileChanges(files);
    },
  };
});
jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: () =>
    function MockDiffEditor({ original, modified }: DiffEditorProps) {
      return React.createElement('div', {
        'data-monaco-diff': true,
        'data-original': original,
        'data-modified': modified,
      });
    },
}));

const originalJsonParse = JSON.parse;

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
    MouseEvent: window.MouseEvent,
    getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('Memoization test root missing');
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function makePart(tool: string, state: ToolState): ToolPart {
  return {
    id: 'part',
    sessionID: 'session',
    messageID: 'message',
    type: 'tool',
    callID: 'call',
    tool,
    state,
  };
}

function completedState(
  input: Record<string, unknown>,
  output: string,
  metadata: Record<string, unknown> = {}
): ToolState {
  return {
    status: 'completed',
    input,
    output,
    title: 'Tool',
    metadata,
    time: { start: 1, end: 2 },
  };
}

function CardHarness({
  card,
  toolPart,
}: {
  card: React.ComponentType<{ toolPart: ToolPart }>;
  toolPart: ToolPart;
}) {
  return createElement(card, { toolPart });
}

const unifiedPatch = [
  '--- /workspace/src/file.ts',
  '+++ /workspace/src/file.ts',
  '@@ -1,2 +1,2 @@',
  ' context',
  '-before',
  '+after',
  '',
].join('\n');

describe('tool card memoization', () => {
  let root: Root | undefined;
  let container: HTMLElement;
  let cleanup: () => void;

  beforeAll(() => {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
  });

  beforeEach(() => {
    for (const key of Object.keys(mockCounts) as (keyof typeof mockCounts)[]) {
      mockCounts[key] = 0;
    }
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      mockCounts.jsonParse++;
      return originalJsonParse(...args);
    }) as typeof JSON.parse;
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.replaceChildren();
    JSON.parse = originalJsonParse;
  });

  afterAll(() => cleanup());

  function render(card: React.ComponentType<{ toolPart: ToolPart }>, part: ToolPart) {
    if (!root) root = createRoot(container);
    act(() => {
      root?.render(createElement(CardHarness, { card, toolPart: part }));
    });
  }

  it('skips BashToolCard re-renders and output normalization for unchanged inputs', async () => {
    const { BashToolCard } = await import('./BashToolCard');
    const state = completedState(
      { command: 'echo /workspace/app' },
      '\u001b[32mbuilt\u001b[0m\r\n'
    );
    const part = makePart('bash', state);

    render(BashToolCard, part);
    expect(mockCounts.shellRender).toBe(1);
    expect(mockCounts.normalize).toBe(1);
    expect(container.textContent).toContain('built');

    render(BashToolCard, part);
    expect(mockCounts.shellRender).toBe(1);
    expect(mockCounts.normalize).toBe(1);

    render(BashToolCard, { ...part });
    expect(mockCounts.shellRender).toBe(2);
    expect(mockCounts.normalize).toBe(1);

    const errorState: ToolState = {
      status: 'error',
      input: { command: 'false' },
      metadata: {},
      error: '\u001b[31mfailed\u001b[0m',
      time: { start: 1, end: 2 },
    };
    render(BashToolCard, makePart('bash', errorState));
    expect(mockCounts.shellRender).toBe(3);
    expect(mockCounts.normalize).toBe(3);
    expect(container.textContent).toContain('failed');
  });

  it('skips BackgroundProcessToolCard parsing and normalization for unchanged inputs', async () => {
    const { BackgroundProcessToolCard } = await import('./BackgroundProcessToolCard');
    mockCounts.jsonParse = 0;
    const output = JSON.stringify({
      id: 'proc_1',
      status: 'running',
      last_output: 'old line',
      extra: { nested: true },
    });
    const state = completedState(
      { action: 'status', ready: { port: 3000, timeout: 1000 } },
      output
    );
    const part = makePart('background_process', state);

    render(BackgroundProcessToolCard, part);
    expect(mockCounts.shellRender).toBe(1);
    expect(mockCounts.jsonParse).toBe(1);
    expect(mockCounts.normalize).toBe(3);
    expect(container.textContent).toContain('proc_1');
    expect(container.textContent).toContain('3000');
    expect(container.textContent).toContain('1000 ms');

    render(BackgroundProcessToolCard, part);
    expect(mockCounts.shellRender).toBe(1);
    expect(mockCounts.jsonParse).toBe(1);
    expect(mockCounts.normalize).toBe(3);

    render(BackgroundProcessToolCard, { ...part });
    expect(mockCounts.shellRender).toBe(2);
    expect(mockCounts.jsonParse).toBe(1);
    expect(mockCounts.normalize).toBe(3);

    const readinessState = completedState(
      { action: 'status', ready: { port: 4001, timeout: 2000 } },
      output
    );
    render(BackgroundProcessToolCard, makePart('background_process', readinessState));
    expect(mockCounts.shellRender).toBe(3);
    expect(mockCounts.jsonParse).toBe(1);
    expect(mockCounts.normalize).toBe(3);
    expect(container.textContent).toContain('4001');
    expect(container.textContent).toContain('2000 ms');

    const changedState = completedState(
      { action: 'status', ready: { port: 4001, timeout: 2000 } },
      JSON.stringify({ id: 'proc_2', status: 'stopped', output: 'done' })
    );
    render(BackgroundProcessToolCard, makePart('background_process', changedState));
    expect(mockCounts.jsonParse).toBe(2);
    expect(mockCounts.normalize).toBe(5);
    expect(container.textContent).toContain('proc_2');
    expect(container.textContent).toContain('done');
  });

  it('validates apply-patch files once and memoizes patch work', async () => {
    const { ApplyPatchToolCard } = await import('./ApplyPatchToolCard');
    const state = completedState({ patchText: unifiedPatch }, 'Done', {
      files: [
        {
          filePath: '/workspace/src/file.ts',
          relativePath: 'src/file.ts',
          type: 'update',
          patch: unifiedPatch,
          additions: 1,
          deletions: 1,
        },
      ],
    });
    const part = makePart('apply_patch', state);

    render(ApplyPatchToolCard, part);
    expect(mockCounts.shellRender).toBe(1);
    expect(mockCounts.readApplyPatchFiles).toBe(1);
    expect(mockCounts.getUnifiedPatch).toBe(1);
    expect(mockCounts.sumFileChanges).toBe(1);
    expect(mockCounts.readApplyPatchInputPaths).toBe(0);
    expect(container.textContent).toContain('+after');
    expect(container.textContent).toContain('-before');

    render(ApplyPatchToolCard, part);
    expect(mockCounts.shellRender).toBe(1);
    expect(mockCounts.readApplyPatchFiles).toBe(1);
    expect(mockCounts.getUnifiedPatch).toBe(1);
    expect(mockCounts.sumFileChanges).toBe(1);

    render(ApplyPatchToolCard, { ...part });
    expect(mockCounts.shellRender).toBe(2);
    expect(mockCounts.readApplyPatchFiles).toBe(1);
    expect(mockCounts.getUnifiedPatch).toBe(1);
    expect(mockCounts.sumFileChanges).toBe(1);

    const nextPatch = unifiedPatch.replace('+after', '+updated');
    const changedState = completedState({ patchText: nextPatch }, 'Done', {
      files: [
        {
          filePath: '/workspace/src/file.ts',
          relativePath: 'src/file.ts',
          type: 'update',
          patch: nextPatch,
          additions: 1,
          deletions: 1,
        },
      ],
    });
    render(ApplyPatchToolCard, makePart('apply_patch', changedState));
    expect(mockCounts.getUnifiedPatch).toBe(2);
    expect(mockCounts.readApplyPatchFiles).toBe(2);
    expect(mockCounts.sumFileChanges).toBe(2);
    expect(container.textContent).toContain('+updated');
  });

  it('memoizes fallback patch path scanning when file metadata is absent', async () => {
    const { ApplyPatchToolCard } = await import('./ApplyPatchToolCard');
    const state = completedState(
      { patchText: '*** Begin Patch\n*** Add File: src/new.ts\n+new\n*** End Patch' },
      'Done',
      {}
    );
    const part = makePart('apply_patch', state);

    render(ApplyPatchToolCard, part);
    expect(mockCounts.readApplyPatchInputPaths).toBe(1);
    expect(container.textContent).toContain('src/new.ts');

    render(ApplyPatchToolCard, part);
    expect(mockCounts.readApplyPatchInputPaths).toBe(1);

    render(ApplyPatchToolCard, { ...part });
    expect(mockCounts.readApplyPatchInputPaths).toBe(1);
  });

  it('memoizes ToolDiff and keeps validation for direct callers', async () => {
    const { ToolDiff } = await import('./ToolDiff');
    const element = (patch: string, patchValidated?: boolean, filePath = 'src/file.ts') =>
      createElement(ToolDiff, { patch, filePath, patchValidated });
    if (!root) root = createRoot(container);

    act(() => {
      root?.render(element(unifiedPatch));
    });
    expect(mockCounts.getUnifiedPatch).toBe(1);
    expect(container.textContent).toContain('+after');

    act(() => {
      root?.render(element(unifiedPatch));
    });
    expect(mockCounts.getUnifiedPatch).toBe(1);

    act(() => {
      root?.render(element(unifiedPatch, false, 'src/renamed.ts'));
    });
    expect(mockCounts.getUnifiedPatch).toBe(1);

    act(() => {
      root?.render(element(unifiedPatch, true));
    });
    expect(mockCounts.getUnifiedPatch).toBe(1);

    act(() => {
      root?.render(element(unifiedPatch.replace('+after', '+memoized'), true));
    });
    expect(mockCounts.getUnifiedPatch).toBe(1);
    expect(container.textContent).toContain('+memoized');

    act(() => {
      root?.render(element('not a unified patch'));
    });
    expect(mockCounts.getUnifiedPatch).toBe(2);
    expect(container.textContent).toContain('Diff preview unavailable');
  });
});
