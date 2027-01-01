// oxlint-disable max-lines
import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';

import { describe, expect, it, vi } from 'vitest';
import type * as ReactI18next from 'react-i18next';

import { ToolDiffPreview } from './tool-diff-preview';
import {
  DIFF_FIRST_PAINT_ROWS,
  DIFF_MOUNT_BATCH_ROWS,
  type ToolDiffModel,
} from './tool-diff-model';
import { type ParsedDiffLine } from '@/lib/pr-review/diff/parse-patch';
import { type DiffLine as DiffLineComponent } from '@/components/pr-review/diff/diff-line';

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'RNText',
  Pressable: 'Pressable',
  // The real DiffLine (mounted below) reads the color scheme for its palette.
  useColorScheme: () => 'light',
}));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    background: '#FBFAF5',
    foreground: '#14130F',
    good: '#278150',
    destructive: '#BE4E3F',
    mutedForeground: '#6F6A61',
  }),
}));
vi.mock('@/lib/pr-review/diff/highlight', () => ({
  highlightLine: (text: string) => [{ text, className: null }],
}));
vi.mock('@/components/pr-review/diff/diff-line', () => ({ DiffLine: 'DiffLine' }));

function makeModel(overrides: Partial<ToolDiffModel> = {}): ToolDiffModel {
  return {
    lines: [
      { type: 'del', oldLine: 1, text: 'old', noNewlineAtEndOfFile: false },
      { type: 'add', newLine: 1, text: 'new', noNewlineAtEndOfFile: false },
    ],
    filePath: 'src/app.tsx',
    language: 'typescript',
    truncated: false,
    tool: 'edit',
    ...overrides,
  };
}

function makeLines(count: number): ParsedDiffLine[] {
  return Array.from({ length: count }, (_, index) => ({
    type: 'add' as const,
    newLine: index + 1,
    text: `line ${index}`,
    noNewlineAtEndOfFile: false,
  }));
}

function previewElement(m: ToolDiffModel, partId = 'part-1'): React.ReactElement {
  return React.createElement(ToolDiffPreview, { model: m, partId });
}

/**
 * Mount without letting the batch timers run: the synchronous act flushes the
 * mount effects but leaves a `setTimeout(0)` batch pending, so the caller sees
 * the preview's first commit.
 */
function mountFirstCommit(m: ToolDiffModel, partId = 'part-1'): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(previewElement(m, partId));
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
  m: ToolDiffModel,
  partId: string
): void {
  act(() => {
    renderer.update(previewElement(m, partId));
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

function truncatedLabelOf(
  root: TestRenderer.ReactTestInstance
): TestRenderer.ReactTestInstance | undefined {
  return findByType(root, 'Text').find(
    node =>
      (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
      'common.contentTruncated'
  );
}

function diffLineKeyIds(root: TestRenderer.ReactTestInstance): string[] {
  return findByType(root, 'DiffLine').map(node => (node.props as { keyId: string }).keyId);
}

describe('ToolDiffPreview', () => {
  it('passes keyId with partId and index', () => {
    const renderer = mountFirstCommit(makeModel({ language: null }), 'xyz');
    const diffLines = findByType(renderer.root, 'DiffLine');
    const line0 = diffLines[0];
    const line1 = diffLines[1];
    if (!line0 || !line1) {
      throw new Error('diffLines entries missing');
    }
    expect((line0.props as { keyId: unknown }).keyId).toBe('xyz:0');
    expect((line1.props as { keyId: unknown }).keyId).toBe('xyz:1');
  });

  it('omits onTap from every DiffLine (read-only preview)', () => {
    const renderer = mountFirstCommit(makeModel({ language: null }));
    const diffLines = findByType(renderer.root, 'DiffLine');
    for (const el of diffLines) {
      expect((el.props as { onTap?: unknown }).onTap).toBeUndefined();
    }
  });

  it('omits isSelected from every DiffLine', () => {
    const renderer = mountFirstCommit(makeModel({ language: null }));
    const diffLines = findByType(renderer.root, 'DiffLine');
    for (const el of diffLines) {
      expect((el.props as { isSelected?: unknown }).isSelected).toBeUndefined();
    }
  });

  it('shows the Truncated label when the model is truncated', () => {
    const renderer = mountFirstCommit(makeModel({ truncated: true, language: null }));
    const truncatedLabel = truncatedLabelOf(renderer.root);
    expect(truncatedLabel).toBeDefined();
    if (!truncatedLabel) {
      throw new Error('truncatedLabel not found');
    }
    expect((truncatedLabel.props as { children?: string }).children).toBe('common.truncated');
  });

  it('keeps the Truncated label outside the LTR diff grid', () => {
    const renderer = mountFirstCommit(makeModel({ truncated: true, language: null }));
    const ltrView = findByType(renderer.root, 'View').find(
      node => (node.props as { style?: { direction?: string } }).style?.direction === 'ltr'
    );
    const truncatedLabel = truncatedLabelOf(renderer.root);
    expect(ltrView).toBeDefined();
    expect(truncatedLabel).toBeDefined();
    if (!ltrView || !truncatedLabel) {
      throw new Error('expected LTR view and truncated label');
    }
    let ancestor = truncatedLabel.parent;
    while (ancestor) {
      expect(ancestor).not.toBe(ltrView);
      ancestor = ancestor.parent;
    }
  });

  it('does not show the Truncated label when the model is not truncated', () => {
    const renderer = mountFirstCommit(makeModel({ truncated: false, language: null }));
    expect(truncatedLabelOf(renderer.root)).toBeUndefined();
  });

  it('renders an empty container when the model has no lines', () => {
    const renderer = mountFirstCommit(makeModel({ lines: [], language: null, truncated: false }));
    const diffLines = findByType(renderer.root, 'DiffLine');
    expect(diffLines).toHaveLength(0);
  });

  it('bounds the first commit to DIFF_FIRST_PAINT_ROWS rows', async () => {
    // Regression: every capped diff line mounted and highlighted in the frame
    // that opened a large edit preview, blocking the UI thread before paint.
    const model = makeModel({ lines: makeLines(200) });
    const renderer = mountFirstCommit(model);
    const diffLines = findByType(renderer.root, 'DiffLine');
    expect(diffLines).toHaveLength(DIFF_FIRST_PAINT_ROWS);
    for (const [index, el] of diffLines.entries()) {
      const props = el.props as {
        keyId: string;
        line: unknown;
        language: unknown;
        onTap?: unknown;
        isSelected?: unknown;
      };
      expect(props.keyId).toBe(`part-1:${index}`);
      expect(props.line).toBe(model.lines[index]);
      expect(props.language).toBe('typescript');
      expect(props.onTap).toBeUndefined();
      expect(props.isSelected).toBeUndefined();
    }
    await unmount(renderer);
  });

  it('mounts remaining rows in document order in bounded batches', async () => {
    const totalLines = 300;
    const model = makeModel({ lines: makeLines(totalLines) });
    const renderer = mountFirstCommit(model);

    const mountedHistory = [findByType(renderer.root, 'DiffLine').length];
    expect(mountedHistory[0]).toBe(DIFF_FIRST_PAINT_ROWS);

    while ((mountedHistory.at(-1) ?? 0) < totalLines) {
      // eslint-disable-next-line no-await-in-loop -- one tick per bounded mount batch
      await tick();
      mountedHistory.push(findByType(renderer.root, 'DiffLine').length);
      const keyIds = diffLineKeyIds(renderer.root);
      expect(keyIds).toEqual(
        Array.from({ length: keyIds.length }, (_, index) => `part-1:${index}`)
      );
    }

    expect(mountedHistory.at(-1)).toBe(totalLines);
    for (const [index, mounted] of mountedHistory.entries()) {
      const previous = index === 0 ? 0 : (mountedHistory[index - 1] ?? 0);
      expect(mounted - previous).toBeLessThanOrEqual(DIFF_MOUNT_BATCH_ROWS);
    }
    await unmount(renderer);
  });

  it('resets the mounted row budget when partId changes', async () => {
    const model = makeModel({ lines: makeLines(400) });
    const renderer = mountFirstCommit(model, 'part-a');
    await tick();
    await tick();
    expect(findByType(renderer.root, 'DiffLine').length).toBeGreaterThan(DIFF_FIRST_PAINT_ROWS);

    updateFirstCommit(renderer, model, 'part-b');
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(DIFF_FIRST_PAINT_ROWS);
    const keyIds = diffLineKeyIds(renderer.root);
    expect(keyIds[0]).toBe('part-b:0');
    expect(keyIds.at(-1)).toBe(`part-b:${DIFF_FIRST_PAINT_ROWS - 1}`);
    await unmount(renderer);
  });

  it('shows the Truncated label for a large diff only after all rows mount', async () => {
    const model = makeModel({ lines: makeLines(100), truncated: true });
    const renderer = mountFirstCommit(model);
    expect(truncatedLabelOf(renderer.root)).toBeUndefined();

    for (
      let guard = 0;
      guard < 10 && findByType(renderer.root, 'DiffLine').length < 100;
      guard += 1
    ) {
      // eslint-disable-next-line no-await-in-loop -- one tick per bounded mount batch
      await tick();
    }
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(100);
    expect(truncatedLabelOf(renderer.root)).toBeDefined();
    await unmount(renderer);
  });

  it('cancels the pending batch timer on unmount', () => {
    vi.useFakeTimers();
    try {
      const renderer = mountFirstCommit(makeModel({ lines: makeLines(200) }));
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

describe('DiffLine code container accessibility', () => {
  // The E2E edit-detail hierarchy failed S3 because the code container's
  // `accessibilityLabel` was set but the container was not marked
  // `accessible`, so iOS exposed only the selectable code text. This test
  // mounts the REAL `DiffLine` (bypassing the string mock used above) and
  // proves the code container is the accessibility element carrying the
  // status word + line number.
  it('exposes the status word and line number on the rendered code container', async () => {
    const { DiffLine } = await vi.importActual<{ DiffLine: typeof DiffLineComponent }>(
      '@/components/pr-review/diff/diff-line'
    );

    const deletedLine: ParsedDiffLine = {
      type: 'del',
      oldLine: 1,
      text: 'greeting = "hello"',
      noNewlineAtEndOfFile: false,
    };
    const addedLine: ParsedDiffLine = {
      type: 'add',
      newLine: 1,
      text: 'greeting = "goodbye"',
      noNewlineAtEndOfFile: false,
    };

    const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    await act(async () => {
      await Promise.resolve();
      rendererRef.current = TestRenderer.create(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(DiffLine, { line: deletedLine, language: 'typescript', keyId: 'k0' }),
          React.createElement(DiffLine, { line: addedLine, language: 'typescript', keyId: 'k1' })
        )
      );
    });
    const renderer = rendererRef.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }

    const codeContainers = renderer.root.findAll(node => {
      const props = node.props as { accessibilityLabel?: string } | null;
      return typeof props?.accessibilityLabel === 'string';
    });
    expect(codeContainers).toHaveLength(2);

    const labels = codeContainers
      .map(node => node.props as { accessibilityLabel: string; accessible?: boolean })
      .toSorted((a, b) => a.accessibilityLabel.localeCompare(b.accessibilityLabel));

    expect(labels[0]?.accessibilityLabel).toBe('Added line 1: greeting = "goodbye"');
    expect(labels[1]?.accessibilityLabel).toBe('Deleted line 1: greeting = "hello"');
    for (const host of labels) {
      expect(host.accessible).toBe(true);
    }
  });
});
