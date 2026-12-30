import { createElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactI18next from 'react-i18next';
import { act, TestRenderer } from '@/test/renderer';

import { ToolPatchPreview } from './tool-patch-preview';
import { type ToolPatchFile, type ToolPatchModel } from './tool-patch-model';
import { type ParsedDiffLine } from '@/lib/pr-review/diff/parse-patch';

const viewport = vi.hoisted(() => ({ rows: 12 }));
const FLASH_LIST_VIEWPORT_ROWS = 12;

vi.mock('@shopify/flash-list', async () => {
  const ReactRuntime = await import('react');
  const flashListMock = (props: {
    data?: (unknown | undefined)[];
    renderItem?: (info: { item: unknown | undefined; index: number }) => ReactNode;
    keyExtractor?: (item: unknown | undefined, index: number) => string;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
  }) => {
    const visible = (props.data ?? []).slice(0, viewport.rows);
    return ReactRuntime.createElement(
      'FlashList',
      props,
      props.ListHeaderComponent,
      ...visible.map((item, index) =>
        ReactRuntime.createElement(
          ReactRuntime.Fragment,
          { key: props.keyExtractor?.(item, index) ?? index },
          props.renderItem?.({ item, index }) ?? null
        )
      ),
      props.ListFooterComponent
    );
  };
  return { FlashList: flashListMock };
});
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

type PreviewChrome = {
  header?: ReactElement;
  footer?: ReactElement;
};

function previewElement(
  model: ToolPatchModel,
  partId = 'part-1',
  chrome: PreviewChrome = {}
): ReactElement {
  return createElement(ToolPatchPreview, { model, partId, ...chrome });
}

function mount(
  model: ToolPatchModel,
  partId = 'part-1',
  chrome: PreviewChrome = {}
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(previewElement(model, partId, chrome));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function update(
  renderer: TestRenderer.ReactTestRenderer,
  model: ToolPatchModel,
  options: PreviewChrome & { partId?: string } = {}
): void {
  const { partId = 'part-1', ...chrome } = options;
  act(() => {
    renderer.update(previewElement(model, partId, chrome));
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
  beforeEach(() => {
    viewport.rows = FLASH_LIST_VIEWPORT_ROWS;
  });

  it('renders the file path header for every file', () => {
    const renderer = mount(
      makeModel({ files: [makeFile({ path: 'src/a.ts' }), makeFile({ path: 'src/b.ts' })] })
    );
    expect(findText(renderer.root, 'src/a.ts')).toHaveLength(1);
    expect(findText(renderer.root, 'src/b.ts')).toHaveLength(1);
  });

  it('renders a repo-relative header for an absolute cloud workspace path', () => {
    const renderer = mount(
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
    const updateFile = makeFile({ path: 'src/b.ts', operation: 'update' });
    const del = makeFile({ path: 'src/c.ts', operation: 'delete' });
    const renderer = mount(makeModel({ files: [add, updateFile, del] }));
    expect(findText(renderer.root, 'common.added')).toHaveLength(1);
    expect(findText(renderer.root, 'common.updated')).toHaveLength(1);
    expect(findText(renderer.root, 'common.deleted')).toHaveLength(1);
  });

  it('renders a DiffLine for every model line', () => {
    const renderer = mount(makeModel());
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(2);
  });

  it('passes the line and language to every DiffLine', () => {
    const lines: ParsedDiffLine[] = [
      { type: 'del', oldLine: 1, text: 'old', noNewlineAtEndOfFile: false },
      { type: 'add', newLine: 1, text: 'new', noNewlineAtEndOfFile: false },
    ];
    const renderer = mount(makeModel({ files: [makeFile({ lines, language: 'python' })] }));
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
    const renderer = mount(
      makeModel({ files: [makeFile({ lines }), makeFile({ lines, path: 'src/b.ts' })] }),
      'xyz'
    );
    expect(diffLineKeyIds(renderer.root)).toEqual(['xyz:0:0', 'xyz:0:1', 'xyz:1:0', 'xyz:1:1']);
  });

  it('renders the header of an empty file with no DiffLines', () => {
    const del = makeFile({ path: 'src/gone.ts', operation: 'delete', lines: [] });
    const renderer = mount(makeModel({ files: [del] }));
    expect(findText(renderer.root, 'src/gone.ts')).toHaveLength(1);
    expect(findText(renderer.root, 'common.deleted')).toHaveLength(1);
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(0);
  });

  it('renders an empty list when the model has no files', () => {
    const renderer = mount(makeModel({ files: [] }));
    expect(findByType(renderer.root, 'DiffLine')).toHaveLength(0);
    expect(findByType(renderer.root, 'Text')).toHaveLength(0);
  });

  it('shows the Truncated label in the list footer when the model is truncated', () => {
    const renderer = mount(makeModel({ truncated: true }));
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
    const [list] = findByType(renderer.root, 'FlashList');
    expect(list?.props).toHaveProperty('ListFooterComponent');
  });

  it('does not show the Truncated label when the model is not truncated', () => {
    const renderer = mount(makeModel({ truncated: false }));
    const texts = findByType(renderer.root, 'Text');
    const truncatedLabel = texts.find(
      node =>
        (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
        'common.contentTruncated'
    );
    expect(truncatedLabel).toBeUndefined();
  });

  it('flattens rows in file order, with a header before each file and its lines', () => {
    viewport.rows = 100;
    const model = makeModel({
      files: [
        makeFile({ path: 'src/a.ts', lines: makeLines(2) }),
        makeFile({ path: 'src/empty.ts', operation: 'add', lines: [] }),
        makeFile({ path: 'src/gone.ts', operation: 'delete', lines: [] }),
      ],
    });
    const renderer = mount(model, 'p');
    const [list] = findByType(renderer.root, 'FlashList');
    if (!list) {
      throw new Error('FlashList not found');
    }
    const data = (
      list.props as { data?: { kind: string; fileIndex: number; lineIndex?: number }[] }
    ).data;
    expect(data?.map(row => [row.kind, row.fileIndex, row.lineIndex])).toEqual([
      ['header', 0, undefined],
      ['line', 0, 0],
      ['line', 0, 1],
      ['header', 1, undefined],
      ['header', 2, undefined],
    ]);
    expect(diffLineKeyIds(renderer.root)).toEqual(['p:0:0', 'p:0:1']);
  });

  it('only mounts the FlashList viewport window of rows on open', async () => {
    // Regression: every capped diff line mounted and highlighted after opening
    // a large patch preview, including rows far below the visible viewport.
    const model = makeModel({
      files: [
        makeFile({ path: 'src/a.ts', lines: makeLines(100) }),
        makeFile({ path: 'src/b.ts', lines: makeLines(100) }),
      ],
    });
    const renderer = mount(model);
    const [list] = findByType(renderer.root, 'FlashList');
    if (!list) {
      throw new Error('FlashList not found');
    }
    expect((list.props as { data?: unknown[] }).data).toHaveLength(202);
    const diffLines = findByType(renderer.root, 'DiffLine');
    expect(diffLines).toHaveLength(FLASH_LIST_VIEWPORT_ROWS - 1);
    expect(diffLines.length).toBeLessThan(202 - 1);
    expect(findText(renderer.root, 'src/b.ts')).toHaveLength(0);
    await unmount(renderer);
  });

  it('does not schedule any timer to mount rows', () => {
    vi.useFakeTimers();
    try {
      const model = makeModel({ files: [makeFile({ lines: makeLines(400) })] });
      const renderer = mount(model);
      expect(vi.getTimerCount()).toBe(0);
      act(() => {
        vi.runAllTimers();
      });
      expect(vi.getTimerCount()).toBe(0);
      expect(findByType(renderer.root, 'DiffLine')).toHaveLength(FLASH_LIST_VIEWPORT_ROWS - 1);
      act(() => {
        renderer.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('enables nested scrolling for the sheet host on Android', () => {
    const renderer = mount(makeModel());
    const [list] = findByType(renderer.root, 'FlashList');
    expect(list && (list.props as { nestedScrollEnabled?: boolean }).nestedScrollEnabled).toBe(
      true
    );
  });

  it('keeps header before rows and truncation/error in the list footer in order', () => {
    viewport.rows = 100;
    const renderer = mount(
      makeModel({ files: [makeFile({ lines: makeLines(1) })], truncated: true }),
      'part-1',
      {
        header: createElement('Text', null, 'preview notice'),
        footer: createElement('Text', null, 'error line'),
      }
    );
    const texts = findByType(renderer.root, 'Text').map(
      node => (node.props as { children?: unknown }).children
    );
    expect(texts).toEqual([
      'preview notice',
      'src/app.ts',
      'common.updated',
      'common.truncated',
      'error line',
    ]);
  });

  it('keeps FlashList callbacks identity-stable and tolerates missing items or indices', () => {
    const files = [makeFile()];
    const renderer = mount(makeModel({ files }), 'part-1');
    const [firstList] = findByType(renderer.root, 'FlashList');
    const firstProps = firstList?.props as {
      renderItem: (info: { item: unknown; index: number | undefined }) => ReactNode;
      keyExtractor: (item: unknown, index: number | undefined) => string;
      getItemType: (item: unknown) => string;
    };

    update(renderer, makeModel({ files }), { partId: 'part-1' });
    const [secondList] = findByType(renderer.root, 'FlashList');
    const secondProps = secondList?.props as typeof firstProps;
    expect(secondProps.renderItem).toBe(firstProps.renderItem);
    expect(secondProps.keyExtractor).toBe(firstProps.keyExtractor);
    expect(secondProps.getItemType).toBe(firstProps.getItemType);

    expect(firstProps.renderItem({ item: undefined, index: 0 })).toBeNull();
    expect(() => firstProps.keyExtractor(undefined, undefined)).not.toThrow();
    expect(firstProps.keyExtractor(undefined, undefined)).toContain('missing');
    expect(firstProps.getItemType(undefined)).toBeTruthy();
  });

  it('keys rows by partId so a part switch remounts the rows cleanly', () => {
    const model = makeModel({ files: [makeFile()] });
    const renderer = mount(model, 'part-a');
    expect(diffLineKeyIds(renderer.root)).toEqual(['part-a:0:0', 'part-a:0:1']);
    update(renderer, model, { partId: 'part-b' });
    expect(diffLineKeyIds(renderer.root)).toEqual(['part-b:0:0', 'part-b:0:1']);
  });
});
