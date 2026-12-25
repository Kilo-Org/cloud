import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactI18next from 'react-i18next';

import {
  DIFF_FIRST_PAINT_LINES,
  DIFF_LINE_MOUNT_BATCH,
  ToolDiffPreview,
} from './tool-diff-preview';
import { type ToolDiffModel } from './tool-diff-model';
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

function elementFor(m: ToolDiffModel, partId: string): React.ReactElement {
  return React.createElement(ToolDiffPreview, { model: m, partId });
}

function createRenderer(m: ToolDiffModel, partId = 'part-1'): TestRenderer.ReactTestRenderer {
  const holder: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    holder.current = TestRenderer.create(elementFor(m, partId));
  });
  const renderer = holder.current;
  if (renderer === null) {
    throw new Error('the preview did not render');
  }
  return renderer;
}

function updateRenderer(
  renderer: TestRenderer.ReactTestRenderer,
  m: ToolDiffModel,
  partId: string
): void {
  act(() => {
    renderer.update(elementFor(m, partId));
  });
}

function diffLines(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAllByType('DiffLine');
}

function truncatedLabel(
  renderer: TestRenderer.ReactTestRenderer
): TestRenderer.ReactTestInstance | undefined {
  return renderer.root
    .findAllByType('Text')
    .find(
      el =>
        (el.props as { accessibilityLabel?: string }).accessibilityLabel ===
        'common.contentTruncated'
    );
}

async function advanceOneTick(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ToolDiffPreview', () => {
  it('renders a DiffLine for every model line', () => {
    const renderer = createRenderer(makeModel({ language: null }));
    expect(diffLines(renderer)).toHaveLength(2);
  });

  it('passes the language prop to every DiffLine', () => {
    const renderer = createRenderer(makeModel({ language: 'python' }));
    const lines = diffLines(renderer);
    expect(lines).toHaveLength(2);
    for (const el of lines) {
      expect((el.props as { language: unknown }).language).toBe('python');
    }
  });

  it('passes keyId with partId and index', () => {
    const renderer = createRenderer(makeModel({ language: null }), 'xyz');
    const lines = diffLines(renderer);
    expect(lines).toHaveLength(2);
    const [line0, line1] = lines as [
      TestRenderer.ReactTestInstance,
      TestRenderer.ReactTestInstance,
    ];
    expect((line0.props as { keyId: unknown }).keyId).toBe('xyz:0');
    expect((line1.props as { keyId: unknown }).keyId).toBe('xyz:1');
  });

  it('omits onTap from every DiffLine (read-only preview)', () => {
    const renderer = createRenderer(makeModel({ language: null }));
    for (const el of diffLines(renderer)) {
      expect((el.props as { onTap?: unknown }).onTap).toBeUndefined();
    }
  });

  it('omits isSelected from every DiffLine', () => {
    const renderer = createRenderer(makeModel({ language: null }));
    for (const el of diffLines(renderer)) {
      expect((el.props as { isSelected?: unknown }).isSelected).toBeUndefined();
    }
  });

  it('shows the Truncated label when the model is truncated', () => {
    const renderer = createRenderer(makeModel({ truncated: true, language: null }));
    const label = truncatedLabel(renderer);
    expect(label).toBeDefined();
    if (!label) {
      throw new Error('truncatedLabel not found');
    }
    expect((label.props as { children?: string }).children).toBe('common.truncated');
  });

  it('does not show the Truncated label when the model is not truncated', () => {
    const renderer = createRenderer(makeModel({ truncated: false, language: null }));
    expect(truncatedLabel(renderer)).toBeUndefined();
  });

  it('renders an empty container when the model has no lines', () => {
    const renderer = createRenderer(makeModel({ lines: [], language: null, truncated: false }));
    expect(diffLines(renderer)).toHaveLength(0);
  });

  it('mounts at most the bounded first-paint slice on the initial commit', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const renderer = createRenderer(makeModel({ lines: makeLines(250), language: null }));
    expect(diffLines(renderer)).toHaveLength(DIFF_FIRST_PAINT_LINES);
    expect(vi.getTimerCount()).toBe(1);
    renderer.unmount();
  });

  it('mounts remaining rows in bounded batches per timer tick', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const total = DIFF_FIRST_PAINT_LINES + DIFF_LINE_MOUNT_BATCH + 5;
    const lines = makeLines(total);
    const renderer = createRenderer(makeModel({ lines, language: null }));

    expect(diffLines(renderer)).toHaveLength(DIFF_FIRST_PAINT_LINES);

    await advanceOneTick();
    expect(diffLines(renderer)).toHaveLength(DIFF_FIRST_PAINT_LINES + DIFF_LINE_MOUNT_BATCH);
    expect(vi.getTimerCount()).toBe(1);

    await advanceOneTick();
    expect(diffLines(renderer)).toHaveLength(total);
    expect(vi.getTimerCount()).toBe(0);
    renderer.unmount();
  });

  it('resets mounted rows to the first-paint slice when the diff changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const lines = makeLines(250);
    const renderer = createRenderer(makeModel({ lines, language: null }), 'part-1');

    await advanceOneTick();
    expect(diffLines(renderer)).toHaveLength(DIFF_FIRST_PAINT_LINES + DIFF_LINE_MOUNT_BATCH);

    updateRenderer(renderer, makeModel({ lines, language: null }), 'part-2');
    expect(diffLines(renderer)).toHaveLength(DIFF_FIRST_PAINT_LINES);

    await advanceOneTick();
    expect(diffLines(renderer)).toHaveLength(DIFF_FIRST_PAINT_LINES + DIFF_LINE_MOUNT_BATCH);

    const replacement = makeLines(250);
    updateRenderer(renderer, makeModel({ lines: replacement, language: null }), 'part-2');
    expect(diffLines(renderer)).toHaveLength(DIFF_FIRST_PAINT_LINES);
    renderer.unmount();
  });

  it('clears the pending batch timer on unmount', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const renderer = createRenderer(makeModel({ lines: makeLines(250), language: null }));
    expect(vi.getTimerCount()).toBe(1);

    renderer.unmount();
    expect(vi.getTimerCount()).toBe(0);

    await advanceOneTick();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, DIFF_FIRST_PAINT_LINES])(
    'mounts %i small diff rows synchronously with no pending timers',
    count => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const renderer = createRenderer(makeModel({ lines: makeLines(count), language: null }));
      expect(diffLines(renderer)).toHaveLength(count);
      expect(vi.getTimerCount()).toBe(0);
      renderer.unmount();
    }
  );

  it('shows the Truncated label only after all rows are mounted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const lines = makeLines(DIFF_FIRST_PAINT_LINES + 1);
    const renderer = createRenderer(makeModel({ lines, language: null, truncated: true }));

    expect(truncatedLabel(renderer)).toBeUndefined();

    await advanceOneTick();
    expect(diffLines(renderer)).toHaveLength(lines.length);
    expect(truncatedLabel(renderer)).toBeDefined();
    renderer.unmount();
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
