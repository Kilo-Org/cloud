import { createElement, Fragment, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { type FilePreview, FilePreviewSheet } from './file-preview-sheet';
import { chunkPreviewText, PREVIEW_CHUNK_MAX_CHARS } from '@/lib/ssh/files/preview-chunks';

const flashListMock = vi.hoisted(
  () =>
    (props: {
      data: readonly string[];
      renderItem?: (info: { item: string; index: number }) => ReactNode;
    }) =>
      createElement(
        'FlashList',
        props,
        props.data.map((item, index) =>
          createElement(
            Fragment,
            { key: String(index) },
            props.renderItem ? props.renderItem({ item, index }) : null
          )
        )
      )
);

vi.mock('react-native', () => ({ ScrollView: 'ScrollView', View: 'View' }));
vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/image-viewer', () => ({ ImageViewer: 'ImageViewer' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: 'tap-target' }));

function textPreview(overrides: Partial<FilePreview> = {}): FilePreview {
  return {
    name: 'log.txt',
    kind: 'text',
    loading: false,
    text: 'hello',
    uri: null,
    code: null,
    ...overrides,
  };
}

function renderSheet(preview: FilePreview | null): ReturnType<typeof TestRenderer.create> {
  const holder: { mounted?: ReturnType<typeof TestRenderer.create> } = {};
  act(() => {
    holder.mounted = TestRenderer.create(
      <FilePreviewSheet
        preview={preview}
        onClose={vi.fn<() => void>()}
        onShare={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
      />
    );
  });
  if (!holder.mounted) {
    throw new Error('FilePreviewSheet did not mount');
  }
  return holder.mounted;
}

describe('FilePreviewSheet', () => {
  it('virtualizes large text previews in FlashList with memoized selectable chunks', () => {
    const text = 'x'.repeat(PREVIEW_CHUNK_MAX_CHARS * 3 + 10);
    const mounted = renderSheet(textPreview({ text }));

    expect(mounted.root.findAllByType('FlashList')).toHaveLength(1);
    expect(mounted.root.findAllByType('ScrollView')).toHaveLength(0);

    const chunks = chunkPreviewText(text);
    const texts = mounted.root.findAllByType('Text').filter(node => node.props.selectable === true);
    expect(texts).toHaveLength(chunks.length);
    expect(texts.map(node => node.props.className)).toEqual(
      Array.from(
        { length: chunks.length },
        () => 'font-mono text-xs leading-[1rem] text-foreground'
      )
    );
    const renderedChunks = texts.map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
    expect(renderedChunks.join('')).toBe(text);

    act(() => {
      mounted.unmount();
    });
  });

  it('drops the boundary newline between rendered chunks so no blank line is added', () => {
    const lineCount = 205;
    const text = Array.from({ length: lineCount }, (_, i) => `line ${i}\n`).join('');
    const mounted = renderSheet(textPreview({ text }));

    const texts = mounted.root.findAllByType('Text').filter(node => node.props.selectable === true);
    const renderedChunks = texts.map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
    expect(renderedChunks.length).toBeGreaterThan(1);
    expect(renderedChunks.every(chunk => !chunk.endsWith('\n'))).toBe(true);
    expect(renderedChunks.join('\n')).toBe(text.replace(/\n$/, ''));

    act(() => {
      mounted.unmount();
    });
  });

  it('drops CRLF boundary line endings between rendered chunks so no blank line is added', () => {
    const lineCount = 205;
    const text = Array.from({ length: lineCount }, (_, i) => `line ${i}\r\n`).join('');
    const mounted = renderSheet(textPreview({ text }));

    const texts = mounted.root.findAllByType('Text').filter(node => node.props.selectable === true);
    const renderedChunks = texts.map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
    expect(renderedChunks.length).toBeGreaterThan(1);
    expect(renderedChunks.every(chunk => !/[\r\n]$/.test(chunk))).toBe(true);
    expect(renderedChunks.join('\r\n')).toBe(text.replace(/\r\n$/, ''));

    act(() => {
      mounted.unmount();
    });
  });

  it('renders a lone boundary newline chunk as empty text', () => {
    const text = `${'z'.repeat(PREVIEW_CHUNK_MAX_CHARS)}\n`;
    const mounted = renderSheet(textPreview({ text }));

    const texts = mounted.root.findAllByType('Text').filter(node => node.props.selectable === true);
    const renderedChunks = texts.map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
    expect(renderedChunks).toEqual([text.slice(0, -1), '']);
    expect(renderedChunks.join('')).toBe(text.slice(0, -1));

    act(() => {
      mounted.unmount();
    });
  });

  it('keeps each chunk bounded for a single-line preview without newlines', () => {
    const text = 'y'.repeat(PREVIEW_CHUNK_MAX_CHARS * 2);
    const mounted = renderSheet(textPreview({ text }));

    const flashList = mounted.root.findAllByType('FlashList')[0];
    if (!flashList) {
      throw new Error('FlashList not found');
    }
    const data = flashList.props.data as string[];
    expect(data).toHaveLength(2);
    expect(data.every(chunk => chunk.length <= PREVIEW_CHUNK_MAX_CHARS)).toBe(true);
    expect(flashList.props.contentContainerStyle).toEqual({ paddingBottom: 16 });

    act(() => {
      mounted.unmount();
    });
  });

  it('renders nothing for a null preview', () => {
    const mounted = renderSheet(null);
    expect(mounted.toJSON()).toBeNull();
  });

  it('renders images through the image viewer', () => {
    const mounted = renderSheet(
      textPreview({ kind: 'image', uri: 'file:///tmp/image.png', text: null })
    );
    expect(mounted.root.findAllByType('ImageViewer')).toHaveLength(1);
    expect(mounted.root.findAllByType('FlashList')).toHaveLength(0);
  });

  it('shows the loading state without a list', () => {
    const mounted = renderSheet(textPreview({ loading: true, text: null }));
    expect(mounted.root.findAllByType('ActivityIndicator')).toHaveLength(1);
    expect(mounted.root.findAllByType('FlashList')).toHaveLength(0);
  });

  it('offers retry for retryable errors but not for too-large files', () => {
    const retryable = renderSheet(textPreview({ code: 'Network', text: null }));
    expect(retryable.root.findAllByType('Button')).toHaveLength(1);
    expect(retryable.root.findAllByType('FlashList')).toHaveLength(0);
    act(() => {
      retryable.unmount();
    });

    const tooLarge = renderSheet(textPreview({ code: 'TooLarge', text: null }));
    expect(tooLarge.root.findAllByType('Button')).toHaveLength(0);
    expect(tooLarge.root.findAllByType('FlashList')).toHaveLength(0);
    act(() => {
      tooLarge.unmount();
    });
  });

  it('offers Share only when the preview has content to share', () => {
    const loaded = renderSheet(textPreview());
    expect(loaded.root.findAllByType('SheetHeader')[0]?.props.onShare).toEqual(
      expect.any(Function)
    );
    act(() => {
      loaded.unmount();
    });

    const tooLarge = renderSheet(textPreview({ code: 'TooLarge', text: null }));
    expect(tooLarge.root.findAllByType('SheetHeader')[0]?.props.onShare).toEqual(
      expect.any(Function)
    );
    act(() => {
      tooLarge.unmount();
    });

    const retryable = renderSheet(textPreview({ code: 'Network', text: null }));
    expect(retryable.root.findAllByType('SheetHeader')[0]?.props.onShare).toBeUndefined();
    act(() => {
      retryable.unmount();
    });
  });
});
