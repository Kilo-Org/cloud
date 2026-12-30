// oxlint-disable max-lines -- mounted projection work-count proofs share one renderer harness
import { i18n } from '@/i18n';
import { type FilePart, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ReadToolMarkdownModule from '../read-tool-markdown';
import type * as ToolDiffModelModule from '../tool-diff-model';
import type * as ToolListModelModule from '../tool-list-model';
import type * as ToolPatchMarkerPathsModule from '../tool-patch-marker-paths';
import type * as ToolPatchModelModule from '../tool-patch-model';
import { EditToolCardBody } from './edit-tool-card';
import { PatchToolCardBody } from './patch-tool-card';
import { ReadToolCardBody } from './read-tool-card';
import { TodoToolCardBody } from './todo-tool-card';

const spies = vi.hoisted(() => ({
  resolveReadFileDisplay: vi.fn(),
  buildMarkdownBody: vi.fn(),
  buildReadCodeBody: vi.fn(),
  buildToolDiffModel: vi.fn(),
  buildToolPatchModel: vi.fn(),
  markerPatchFilePaths: vi.fn(),
  buildTodoListModel: vi.fn(),
  buildResultRowsModel: vi.fn(),
  getToolImageAttachments: vi.fn(() => [] as FilePart[]),
  getToolFileAttachments: vi.fn(() => [] as FilePart[]),
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('@/components/ui/icons', () => ({
  Eye: 'Eye',
  FileDiff: 'FileDiff',
  ListTodo: 'ListTodo',
  Pencil: 'Pencil',
  Plug: 'Plug',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('../mono-scroll-block', () => ({ MonoScrollBlock: 'MonoScrollBlock' }));
vi.mock('../read-markdown-body', () => ({ ReadMarkdownBody: 'ReadMarkdownBody' }));
vi.mock('../code-block', () => ({ CodeBlock: 'CodeBlock' }));
vi.mock('../tool-diff-preview', () => ({ ToolDiffPreview: 'ToolDiffPreview' }));
vi.mock('../tool-patch-preview', () => ({ ToolPatchPreview: 'ToolPatchPreview' }));
vi.mock('../tool-card-attachments', () => ({
  getToolImageAttachments: spies.getToolImageAttachments,
  getToolFileAttachments: spies.getToolFileAttachments,
}));
vi.mock('../read-tool-markdown', async importOriginal => {
  const actual = await importOriginal<typeof ReadToolMarkdownModule>();
  spies.resolveReadFileDisplay.mockImplementation(actual.resolveReadFileDisplay);
  spies.buildMarkdownBody.mockImplementation(actual.buildMarkdownBody);
  spies.buildReadCodeBody.mockImplementation(actual.buildReadCodeBody);
  return {
    ...actual,
    resolveReadFileDisplay: spies.resolveReadFileDisplay,
    buildMarkdownBody: spies.buildMarkdownBody,
    buildReadCodeBody: spies.buildReadCodeBody,
  };
});
vi.mock('../tool-diff-model', async importOriginal => {
  const actual = await importOriginal<typeof ToolDiffModelModule>();
  spies.buildToolDiffModel.mockImplementation(actual.buildToolDiffModel);
  return { ...actual, buildToolDiffModel: spies.buildToolDiffModel };
});
vi.mock('../tool-patch-model', async importOriginal => {
  const actual = await importOriginal<typeof ToolPatchModelModule>();
  spies.buildToolPatchModel.mockImplementation(actual.buildToolPatchModel);
  return { ...actual, buildToolPatchModel: spies.buildToolPatchModel };
});
vi.mock('../tool-patch-marker-paths', async importOriginal => {
  const actual = await importOriginal<typeof ToolPatchMarkerPathsModule>();
  spies.markerPatchFilePaths.mockImplementation(actual.markerPatchFilePaths);
  return { ...actual, markerPatchFilePaths: spies.markerPatchFilePaths };
});
vi.mock('../tool-list-model', async importOriginal => {
  const actual = await importOriginal<typeof ToolListModelModule>();
  spies.buildTodoListModel.mockImplementation(actual.buildTodoListModel);
  spies.buildResultRowsModel.mockImplementation(actual.buildResultRowsModel);
  return {
    ...actual,
    buildTodoListModel: spies.buildTodoListModel,
    buildResultRowsModel: spies.buildResultRowsModel,
  };
});
vi.mock('./tool-card-row', () => ({ ToolCardRow: 'ToolCardRow' }));
vi.mock('./tool-error-text', () => ({ ToolErrorText: 'ToolErrorText' }));
vi.mock('./tool-diagnostics', () => ({ ToolDiagnostics: 'ToolDiagnostics' }));
vi.mock('./todo-task-rows', () => ({ TodoTaskRows: 'TodoTaskRows' }));
vi.mock('./generic-tool-card', () => ({ GenericToolCardBody: 'GenericToolCardBody' }));

type Renderer = TestRenderer.ReactTestRenderer;

async function render(element: ReactElement): Promise<Renderer> {
  const holder: { current?: Renderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(element);
  });
  const renderer = holder.current;
  if (renderer === undefined) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function update(renderer: Renderer, element: ReactElement): void {
  act(() => {
    renderer.update(element);
  });
}

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function propsAt(nodes: TestRenderer.ReactTestInstance[]): Record<string, unknown> {
  const node = nodes[0];
  if (!node) {
    throw new Error('Expected a matching node');
  }
  return node.props as Record<string, unknown>;
}

function unmount(renderer: Renderer): void {
  act(() => {
    renderer.unmount();
  });
}

beforeEach(() => {
  spies.resolveReadFileDisplay.mockClear();
  spies.buildMarkdownBody.mockClear();
  spies.buildReadCodeBody.mockClear();
  spies.buildToolDiffModel.mockClear();
  spies.buildToolPatchModel.mockClear();
  spies.markerPatchFilePaths.mockClear();
  spies.buildTodoListModel.mockClear();
  spies.buildResultRowsModel.mockClear();
  spies.getToolImageAttachments.mockClear();
  spies.getToolFileAttachments.mockClear();
  spies.getToolImageAttachments.mockReturnValue([]);
  spies.getToolFileAttachments.mockReturnValue([]);
});

describe('ReadToolCardBody live updates', () => {
  function makeReadPart(text: string, filePath: string): ToolPart {
    return {
      id: 'read-live-1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'tool',
      callID: 'call-read-live',
      tool: 'read',
      state: {
        status: 'completed',
        input: { filePath },
        output: '',
        title: 'read',
        metadata: {
          display: {
            type: 'file',
            path: `/repo/${filePath}`,
            text,
            lineStart: 1,
            lineEnd: 100,
            totalLines: 100,
          },
        },
        time: { start: 1, end: 2 },
      },
    };
  }

  it('resolves once across unrelated updates and skips the code body for markdown', async () => {
    const part = makeReadPart('# Title', 'README.md');
    const renderer = await render(createElement(ReadToolCardBody, { part }));
    expect(spies.resolveReadFileDisplay).toHaveBeenCalledTimes(1);
    expect(spies.buildMarkdownBody).toHaveBeenCalledTimes(1);
    expect(spies.buildReadCodeBody).not.toHaveBeenCalled();
    let bodies = findByType(renderer.root, 'ReadMarkdownBody');
    expect(bodies).toHaveLength(1);
    expect((propsAt(bodies) as { body?: { text?: string } }).body?.text).toBe('# Title');

    const unrelated: ToolPart = {
      ...part,
      id: 'read-live-2',
      state: {
        ...(part.state as Extract<ToolPart['state'], { status: 'completed' }>),
        time: { start: 2, end: 3 },
      },
    };
    update(renderer, createElement(ReadToolCardBody, { part: unrelated }));
    expect(spies.resolveReadFileDisplay).toHaveBeenCalledTimes(1);
    expect(spies.buildMarkdownBody).toHaveBeenCalledTimes(1);
    expect(spies.buildReadCodeBody).not.toHaveBeenCalled();
    bodies = findByType(renderer.root, 'ReadMarkdownBody');
    expect((propsAt(bodies) as { body?: { text?: string } }).body?.text).toBe('# Title');

    const display = {
      type: 'file',
      path: '/repo/README.md',
      text: '# Changed',
      lineStart: 1,
      lineEnd: 1,
      totalLines: 1,
    };
    const changed: ToolPart = {
      ...unrelated,
      state: {
        ...(part.state as Extract<ToolPart['state'], { status: 'completed' }>),
        metadata: { display },
      },
    };
    update(renderer, createElement(ReadToolCardBody, { part: changed }));
    expect(spies.resolveReadFileDisplay).toHaveBeenCalledTimes(2);
    expect(spies.buildMarkdownBody).toHaveBeenCalledTimes(2);
    expect(spies.buildReadCodeBody).not.toHaveBeenCalled();
    bodies = findByType(renderer.root, 'ReadMarkdownBody');
    expect((propsAt(bodies) as { body?: { text?: string } }).body?.text).toBe('# Changed');

    unmount(renderer);
  });

  it('rebuilds localized read bodies when the app language changes', async () => {
    const markdownPart = makeReadPart('# Title', 'README.md');
    const markdownRenderer = await render(createElement(ReadToolCardBody, { part: markdownPart }));
    expect(spies.buildMarkdownBody).toHaveBeenCalledTimes(1);

    const codePart = makeReadPart('const x = 1;', 'src/main.ts');
    const codeRenderer = await render(createElement(ReadToolCardBody, { part: codePart }));
    expect(spies.buildReadCodeBody).toHaveBeenCalledTimes(1);

    await act(async () => {
      await i18n.changeLanguage('ar');
    });
    try {
      update(markdownRenderer, createElement(ReadToolCardBody, { part: markdownPart }));
      expect(spies.buildMarkdownBody).toHaveBeenCalledTimes(2);
      update(codeRenderer, createElement(ReadToolCardBody, { part: codePart }));
      expect(spies.buildReadCodeBody).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
      unmount(markdownRenderer);
      unmount(codeRenderer);
    }
  });

  it('builds the code body for a non-markdown read and skips it for an image read', async () => {
    const part = makeReadPart('const x = 1;', 'src/main.ts');
    const renderer = await render(createElement(ReadToolCardBody, { part }));
    expect(spies.resolveReadFileDisplay).toHaveBeenCalledTimes(1);
    expect(spies.buildReadCodeBody).toHaveBeenCalledTimes(1);
    expect(spies.buildMarkdownBody).not.toHaveBeenCalled();
    let codeBlocks = findByType(renderer.root, 'CodeBlock');
    expect(codeBlocks).toHaveLength(1);
    expect((propsAt(codeBlocks) as { code?: string }).code).toBe('const x = 1;');

    const unrelated: ToolPart = {
      ...part,
      id: 'read-live-2',
      state: {
        ...(part.state as Extract<ToolPart['state'], { status: 'completed' }>),
        time: { start: 2, end: 3 },
      },
    };
    update(renderer, createElement(ReadToolCardBody, { part: unrelated }));
    expect(spies.resolveReadFileDisplay).toHaveBeenCalledTimes(1);
    expect(spies.buildReadCodeBody).toHaveBeenCalledTimes(1);
    codeBlocks = findByType(renderer.root, 'CodeBlock');
    expect((propsAt(codeBlocks) as { code?: string }).code).toBe('const x = 1;');
    unmount(renderer);

    spies.resolveReadFileDisplay.mockClear();
    spies.buildReadCodeBody.mockClear();
    spies.getToolImageAttachments.mockReturnValue([
      {
        id: 'image-1',
        sessionID: 's1',
        messageID: 'm1',
        type: 'file',
        mime: 'image/png',
        url: '',
      },
    ]);
    const imagePart = makeReadPart('Image read successfully', 'image.png');
    const imageRenderer = await render(createElement(ReadToolCardBody, { part: imagePart }));
    expect(spies.resolveReadFileDisplay).toHaveBeenCalledTimes(1);
    expect(spies.buildReadCodeBody).not.toHaveBeenCalled();
    expect(findByType(imageRenderer.root, 'CodeBlock')).toHaveLength(0);
    unmount(imageRenderer);
  });
});

describe('EditToolCardBody live updates', () => {
  function makeEditPart(oldString: string, newString: string): ToolPart {
    return {
      id: 'edit-live-1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'tool',
      callID: 'call-edit-live',
      tool: 'edit',
      state: {
        status: 'completed',
        input: { filePath: 'src/app.ts', oldString, newString },
        output: '',
        title: 'edit',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
  }

  it('memoizes the diff on tool and parsed edit fields across unrelated updates', async () => {
    const oldString = 'const oldLine = 1;\n'.repeat(800);
    const newString = 'const newLine = 2;\n'.repeat(800);
    const part = makeEditPart(oldString, newString);
    const renderer = await render(createElement(EditToolCardBody, { part }));
    expect(spies.buildToolDiffModel).toHaveBeenCalledTimes(1);
    let previews = findByType(renderer.root, 'ToolDiffPreview');
    expect(previews).toHaveLength(1);
    const firstModel = (propsAt(previews) as { model?: unknown }).model;
    expect(firstModel).toBeDefined();

    const unrelated: ToolPart = {
      ...part,
      id: 'edit-live-2',
      state: {
        ...(part.state as Extract<ToolPart['state'], { status: 'completed' }>),
        time: { start: 2, end: 3 },
      },
    };
    update(renderer, createElement(EditToolCardBody, { part: unrelated }));
    expect(spies.buildToolDiffModel).toHaveBeenCalledTimes(1);
    previews = findByType(renderer.root, 'ToolDiffPreview');
    expect((propsAt(previews) as { model?: unknown }).model).toBe(firstModel);

    const changed: ToolPart = {
      ...unrelated,
      state: {
        ...(part.state as Extract<ToolPart['state'], { status: 'completed' }>),
        input: { filePath: 'src/app.ts', oldString, newString: 'const changed = 3;' },
      },
    };
    update(renderer, createElement(EditToolCardBody, { part: changed }));
    expect(spies.buildToolDiffModel).toHaveBeenCalledTimes(2);
    previews = findByType(renderer.root, 'ToolDiffPreview');
    expect((propsAt(previews) as { model?: unknown }).model).not.toBe(firstModel);
    unmount(renderer);
  });
});

describe('PatchToolCardBody live updates', () => {
  function makePatchPart(patchText: string): ToolPart {
    return {
      id: 'patch-live-1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'tool',
      callID: 'call-patch-live',
      tool: 'apply_patch',
      state: {
        status: 'completed',
        input: { patchText },
        output: '',
        title: 'apply_patch',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
  }

  function withMarkerPaths(part: ToolPart, paths: string[]): ToolPart {
    return {
      ...part,
      cloudDetail: {
        version: 1,
        revision: 2,
        omitted: ['input.patchText'],
        omittedCount: 1,
        omittedBytes: 4096,
        summary: { paths },
      },
    } as unknown as ToolPart;
  }

  it('memoizes the patch model and defers marker paths to the fallback', async () => {
    const patchText = '*** Begin Patch\n*** Add File: src/a.ts\n+const a = 1;\n*** End Patch';
    const part = withMarkerPaths(makePatchPart(patchText), ['src/a.ts']);
    const renderer = await render(createElement(PatchToolCardBody, { part }));
    expect(spies.buildToolPatchModel).toHaveBeenCalledTimes(1);
    expect(spies.markerPatchFilePaths).not.toHaveBeenCalled();
    let previews = findByType(renderer.root, 'ToolPatchPreview');
    expect(previews).toHaveLength(1);
    const firstModel = (propsAt(previews) as { model?: unknown }).model;

    const unrelated: ToolPart = {
      ...part,
      id: 'patch-live-2',
      state: {
        ...(part.state as Extract<ToolPart['state'], { status: 'completed' }>),
        time: { start: 2, end: 3 },
      },
    };
    update(renderer, createElement(PatchToolCardBody, { part: unrelated }));
    expect(spies.buildToolPatchModel).toHaveBeenCalledTimes(1);
    expect(spies.markerPatchFilePaths).not.toHaveBeenCalled();
    previews = findByType(renderer.root, 'ToolPatchPreview');
    expect((propsAt(previews) as { model?: unknown }).model).toBe(firstModel);

    const changedPatchText =
      '*** Begin Patch\n*** Add File: src/b.ts\n+const b = 2;\n*** End Patch';
    const changed: ToolPart = {
      ...unrelated,
      state: {
        ...(part.state as Extract<ToolPart['state'], { status: 'completed' }>),
        input: { patchText: changedPatchText },
      },
    };
    update(renderer, createElement(PatchToolCardBody, { part: changed }));
    expect(spies.buildToolPatchModel).toHaveBeenCalledTimes(2);
    expect(spies.markerPatchFilePaths).not.toHaveBeenCalled();
    previews = findByType(renderer.root, 'ToolPatchPreview');
    expect(previews).toHaveLength(1);
    const changedPreview = propsAt(previews) as {
      model?: { files?: { path: string }[] };
    };
    expect(changedPreview.model).toMatchObject({ files: [{ path: 'src/b.ts' }] });
    unmount(renderer);

    spies.buildToolPatchModel.mockClear();
    spies.markerPatchFilePaths.mockClear();
    const fallback = withMarkerPaths(makePatchPart('garbage'), ['src/a.ts']);
    const fallbackRenderer = await render(createElement(PatchToolCardBody, { part: fallback }));
    expect(spies.buildToolPatchModel).toHaveBeenCalledTimes(1);
    expect(spies.markerPatchFilePaths).toHaveBeenCalledTimes(1);
    expect(
      findByType(fallbackRenderer.root, 'Text').some(
        node => (node.props as { children?: unknown }).children === 'src/a.ts'
      )
    ).toBe(true);
    unmount(fallbackRenderer);
  });
});

describe('TodoToolCardBody shared model', () => {
  function makeTodoPart(output: string): ToolPart {
    return {
      id: 'todo-live-1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'tool',
      callID: 'call-todo-live',
      tool: 'todoread',
      state: {
        status: 'completed',
        input: {},
        output,
        title: 'todoread',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
  }

  it('uses a provided model including a cached null without rebuilding', async () => {
    const model = {
      tasks: [{ content: 'Task one', status: 'pending' as const }],
      truncated: false,
    };
    const part = makeTodoPart('');
    const renderer = await render(createElement(TodoToolCardBody, { part, todoModel: model }));
    expect(spies.buildTodoListModel).not.toHaveBeenCalled();
    const rows = findByType(renderer.root, 'TodoTaskRows');
    expect(rows).toHaveLength(1);
    expect((propsAt(rows) as { tasks?: unknown }).tasks).toBe(model.tasks);
    unmount(renderer);

    spies.buildTodoListModel.mockClear();
    const fallbackPart = makeTodoPart('raw output');
    const fallbackRenderer = await render(
      createElement(TodoToolCardBody, { part: fallbackPart, todoModel: null })
    );
    expect(spies.buildTodoListModel).not.toHaveBeenCalled();
    const blocks = findByType(fallbackRenderer.root, 'MonoScrollBlock');
    expect(blocks).toHaveLength(1);
    expect((propsAt(blocks) as { content?: string }).content).toBe('raw output');
    unmount(fallbackRenderer);
  });
});
