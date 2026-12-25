import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type * as ReactI18next from 'react-i18next';
import { act, TestRenderer } from '@/test/renderer';

import { ToolPatchPreview } from './tool-patch-preview';
import {
  PATCH_FIRST_PAINT_ROWS,
  PATCH_MOUNT_BATCH_ROWS,
  type ToolPatchFile,
  type ToolPatchModel,
} from './tool-patch-model';
import { type ParsedDiffLine } from '@/lib/pr-review/diff/parse-patch';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/pr-review/diff/diff-line', () => ({ DiffLine: 'DiffLine' }));

function makeLines(count: number): ParsedDiffLine[] {
  return Array.from({ length: count }, (_, index) => ({
    type: 'add' as const,
    newLine: index + 1,
    text: `line ${index}`,
    noNewlineAtEndOfFile: false,
  }));
}

function makeFile(overrides: Partial<ToolPatchFile> = {}): ToolPatchFile {
  return {
    path: 'src/app.ts',
    operation: 'update',
    lines: [
      { type: 'del', oldLine: 1, text: 'old', noNewlineAtEndOfFile: false },
      { type: 'add', newLine: 1, text: 'new', noNewlineAtEndOfFile: false },
    ],
    language: 'typescript',
    ...overrides,
  };
}

function makeModel(overrides: Partial<ToolPatchModel> = {}): ToolPatchModel {
  return { files: [makeFile()], truncated: false, ...overrides };
}

function previewElement(model: ToolPatchModel, partId = 'part-1'): React.ReactElement {
  return React.createElement(ToolPatchPreview, { model, partId });
}

/**
 * Mount without letting the batch timers run: the synchronous act flushes the
 * mount effects but leaves a `setTimeout(0)` batch pending, so the caller sees
 * the preview's first commit.
 */
function mountFirstCommit(
  model: ToolPatchModel,
  partId = 'part-1'
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(previewElement(model, partId));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

/** Update without letting pending batch timers run. */
function updateFirstCommit(
  renderer: TestRenderer.ReactTestRenderer,
  model: ToolPatchModel,
  partId: string
): void {
  act(() => {
    renderer.update(previewElement(model, partId));
  });
}

async function tick(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

async function unmount(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.unmount();
  });
}

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => String(node.type) === type);
}

function findText(
  root: TestRenderer.ReactTestInstance,
  text: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node => String(node.type) === 'Text' && (node.props as { children?: unknown }).children === text
  );
}

function diffLineKeyIds(root: TestRenderer.ReactTestInstance): string[] {
  return findByType(root, 'DiffLine').map(node => (node.props as { keyId: string }).keyId);
}

describe('ToolPatchPreview', () => {
  it('renders the file path header for every file', () => {
    const renderer = mountFirstCommit(
      makeModel({ files: [makeFile({ path: 'src/a.ts' }), makeFile({ path: 'src/b.ts' })] })
    );
    expect(findText(renderer.root, 'src/a.ts')).toHaveLength(1);
    expect(findText(renderer.root, 'src/b.ts')).toHaveLength(1);
  });

  it('renders a repo-relative header for an absolute cloud workspace path', () => {
    const renderer = mountFirstCommit(
      makeModel({
        files: [
          makeFile({
            path: '/workspace/user-1/sessions/ses_abc123/src/nested/a.ts',
          }),
        ],
      })
    );
    expect(findText(renderer.root, 'src/nested/a.ts')).toHaveLength(1);
    expect(
      findText(renderer.root, '/workspace/user-1/sessions/ses_abc123/src/nested/a.ts')
    ).toHaveLength(0);
  });

  it('renders the operation label for every file', () => {
    const add = makeFile({ path: 'src/a.ts', operation: 'add' });
    const update = makeFile({ path: 'src/b.ts', operation: 'update' });
    const del = makeFile({ path: 'src/c.ts', operation: 'delete' });
    const renderer = mountFirstCommit(makeModel({ files: [add, update, del] }));
    expect(findText(renderer.root, 'common.added')).toHaveLength(1);
    expect(findText(renderer.root, 'common.updated')).toHaveLength(1);
    expect(findText(renderer.root, 'common.deleted')).toHaveLength(1);
  });

  it('renders a DiffLine for every model line', () => {
    const renderer = mountFirstCommit(makeModel());
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(2);
  });

  it('passes the line and language to every DiffLine', () => {
    const lines: ParsedDiffLine[] = [
      { type: 'del', oldLine: 1, text: 'old', noNewlineAtEndOfFile: false },
      { type: 'add', newLine: 1, text: 'new', noNewlineAtEndOfFile: false },
    ];
    const renderer = mountFirstCommit(
      makeModel({ files: [makeFile({ lines, language: 'python' })] })
    );
    const diffLines = findByType(renderer.root, 'DiffLine');
    expect(diffLines).toHaveLength(2);
    for (const [i, node] of diffLines.entries()) {
      expect((node.props as { line: unknown }).line).toBe(lines[i]);
      expect((node.props as { language: unknown }).language).toBe('python');
    }
  });

  it('passes keyId with partId, file index, and line index', () => {
    const lines: ParsedDiffLine[] = [
      { type: 'add', newLine: 1, text: 'a', noNewlineAtEndOfFile: false },
      { type: 'add', newLine: 2, text: 'b', noNewlineAtEndOfFile: false },
    ];
    const renderer = mountFirstCommit(
      makeModel({ files: [makeFile({ lines }), makeFile({ lines, path: 'src/b.ts' })] }),
      'xyz'
    );
    expect(diffLineKeyIds(renderer.root)).toEqual(['xyz:0:0', 'xyz:0:1', 'xyz:1:0', 'xyz:1:1']);
  });

  it('renders the header of an empty file with no DiffLines', () => {
    const del = makeFile({ path: 'src/gone.ts', operation: 'delete', lines: [] });
    const renderer = mountFirstCommit(makeModel({ files: [del] }));
    expect(findText(renderer.root, 'src/gone.ts')).toHaveLength(1);
    expect(findText(renderer.root, 'common.deleted')).toHaveLength(1);
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(0);
  });

  it('renders an empty container when the model has no files', () => {
    const renderer = mountFirstCommit(makeModel({ files: [] }));
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(0);
    expect(findByType(renderer.root, 'Text')).toHaveLength(0);
  });

  it('shows the Truncated label when the model is truncated', () => {
    const renderer = mountFirstCommit(makeModel({ truncated: true }));
    const texts = findByType(renderer.root, 'Text');
    const truncatedLabel = texts.find(
      node =>
        (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
        'common.contentTruncated'
    );
    expect(truncatedLabel).toBeDefined();
    if (!truncatedLabel) {
      throw new Error('truncatedLabel not found');
    }
    expect((truncatedLabel.props as { children?: string }).children).toBe('common.truncated');
  });

  it('does not show the Truncated label when the model is not truncated', () => {
    const renderer = mountFirstCommit(makeModel({ truncated: false }));
    const texts = findByType(renderer.root, 'Text');
    const truncatedLabel = texts.find(
      node =>
        (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
        'common.contentTruncated'
    );
    expect(truncatedLabel).toBeUndefined();
  });

  it('bounds the first commit to PATCH_FIRST_PAINT_ROWS rows', async () => {
    // Regression: every capped diff line mounted and highlighted in the frame
    // that opened a large patch preview, blocking the UI thread before paint.
    const model = makeModel({
      files: [
        makeFile({ path: 'src/a.ts', lines: makeLines(100) }),
        makeFile({ path: 'src/b.ts', lines: makeLines(100) }),
      ],
    });
    const renderer = mountFirstCommit(model);
    const diffLines = findByType(renderer.root, 'DiffLine');
    expect(diffLines).toHaveLength(PATCH_FIRST_PAINT_ROWS - 1);
    expect(diffLines.length + 1).toBe(PATCH_FIRST_PAINT_ROWS);
    expect(findText(renderer.root, 'src/a.ts')).toHaveLength(1);
    expect(findText(renderer.root, 'src/b.ts')).toHaveLength(0);
    await unmount(renderer);
  });

  it('mounts remaining rows in document order in bounded batches', async () => {
    const totalLines = 300;
    const model = makeModel({ files: [makeFile({ lines: makeLines(totalLines) })] });
    const renderer = mountFirstCommit(model);

    const rowHistory = [1 + findByType(renderer.root, 'DiffLine').length];
    expect(rowHistory[0]).toBe(PATCH_FIRST_PAINT_ROWS);

    while ((rowHistory.at(-1) ?? 0) < 1 + totalLines) {
      // eslint-disable-next-line no-await-in-loop -- one tick per bounded mount batch
      await tick();
      rowHistory.push(1 + findByType(renderer.root, 'DiffLine').length);
      const keyIds = diffLineKeyIds(renderer.root);
      expect(keyIds).toEqual(
        Array.from({ length: keyIds.length }, (_, index) => `part-1:0:${index}`)
      );
    }

    expect(rowHistory.at(-1)).toBe(1 + totalLines);
    for (const [index, mounted] of rowHistory.entries()) {
      const previous = index === 0 ? 0 : (rowHistory[index - 1] ?? 0);
      expect(mounted - previous).toBeLessThanOrEqual(PATCH_MOUNT_BATCH_ROWS);
    }
    await unmount(renderer);
  });

  it('resets the mounted row budget when partId changes', async () => {
    const model = makeModel({ files: [makeFile({ lines: makeLines(400) })] });
    const renderer = mountFirstCommit(model, 'part-a');
    await tick();
    await tick();
    expect(findByType(renderer.root, 'DiffLine').length).toBeGreaterThan(
      PATCH_FIRST_PAINT_ROWS - 1
    );

    updateFirstCommit(renderer, model, 'part-b');
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(PATCH_FIRST_PAINT_ROWS - 1);
    const keyIds = diffLineKeyIds(renderer.root);
    expect(keyIds[0]).toBe('part-b:0:0');
    expect(keyIds.at(-1)).toBe(`part-b:0:${PATCH_FIRST_PAINT_ROWS - 2}`);
    await unmount(renderer);
  });

  it('shows the Truncated label for a large patch only after all rows mount', async () => {
    const model = makeModel({
      files: [makeFile({ lines: makeLines(100) })],
      truncated: true,
    });
    const renderer = mountFirstCommit(model);
    const truncatedLabel = (): TestRenderer.ReactTestInstance | undefined =>
      findByType(renderer.root, 'Text').find(
        node =>
          (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
          'common.contentTruncated'
      );
    expect(truncatedLabel()).toBeUndefined();

    for (
      let guard = 0;
      guard < 10 && findByType(renderer.root, 'DiffLine').length < 100;
      guard += 1
    ) {
      // eslint-disable-next-line no-await-in-loop -- one tick per bounded mount batch
      await tick();
    }
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(100);
    expect(truncatedLabel()).toBeDefined();
    await unmount(renderer);
  });

  it('cancels the pending batch timer on unmount', () => {
    vi.useFakeTimers();
    try {
      const renderer = mountFirstCommit(
        makeModel({ files: [makeFile({ lines: makeLines(200) })] })
      );
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      act(() => {
        renderer.unmount();
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
