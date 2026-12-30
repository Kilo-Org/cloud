import { createElement, type ReactElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { ToolResultRows } from './tool-result-rows';
import { type ResultRow } from './tool-list-model';

const VIEWPORT_ROWS = 12;

type FlashListProps = {
  data: readonly (ResultRow | undefined)[];
  keyExtractor: (item: ResultRow | undefined, index: number) => string;
  renderItem: (info: { item: ResultRow | undefined; index: number; target: 'Cell' }) => ReactNode;
  ListHeaderComponent?: ReactNode;
  ListFooterComponent?: ReactNode;
};

vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  return {
    FlashList: function MockFlashList(props: FlashListProps) {
      const cells = props.data
        .slice(0, VIEWPORT_ROWS)
        .map((item, index) =>
          React.createElement(
            React.Fragment,
            { key: props.keyExtractor(item, index) },
            props.renderItem({ item, index, target: 'Cell' })
          )
        );
      return React.createElement(
        'FlashList',
        props,
        props.ListHeaderComponent,
        cells,
        props.ListFooterComponent
      );
    },
  };
});
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(' '),
}));

function rows(count: number): ResultRow[] {
  return Array.from({ length: count }, (_, index) => ({
    text: `src/file-${index}.ts`,
    emphasis: index % 2 === 0,
  }));
}

function hosts(
  renderer: TestRenderer.ReactTestRenderer,
  type: string
): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(node => typeof node.type === 'string' && node.type === type);
}

function listProps(renderer: TestRenderer.ReactTestRenderer): FlashListProps {
  const list = hosts(renderer, 'FlashList')[0];
  if (!list) {
    throw new Error('FlashList not rendered');
  }
  return list.props as unknown as FlashListProps;
}

function classNameOf(node: TestRenderer.ReactTestInstance | undefined): string {
  if (!node) {
    throw new Error('node not rendered');
  }
  return (node.props as { className?: string }).className ?? '';
}

async function mount(element: ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(element);
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

describe('ToolResultRows', () => {
  it('mounts only the viewport window of selectable rows for a capped result', async () => {
    const renderer = await mount(
      createElement(ToolResultRows, {
        caption: 'Found 500 files',
        rows: rows(500),
        truncated: true,
        virtualized: true,
      })
    );

    expect(hosts(renderer, 'FlashList')).toHaveLength(1);
    const selectable = hosts(renderer, 'SelectableText');
    // One caption plus the bounded window; the eager mapping path mounts all
    // 500 row text views.
    expect(selectable).toHaveLength(VIEWPORT_ROWS + 1);
    expect(selectable.length).toBeLessThan(500);
    expect(listProps(renderer).data).toHaveLength(500);

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('keeps caption, emphasized rows, header notice, and truncated marker', async () => {
    const renderer = await mount(
      createElement(ToolResultRows, {
        caption: 'Found 2 files',
        rows: [
          { text: 'src/a.ts:', emphasis: true },
          { text: '  Line 1: needle', emphasis: false },
        ],
        truncated: true,
        header: createElement('Notice', { key: 'notice' }),
        virtualized: true,
      })
    );

    expect(hosts(renderer, 'Notice')).toHaveLength(1);
    const selectables = hosts(renderer, 'SelectableText');
    const caption = selectables.find(node => node.props.children === 'Found 2 files');
    expect(classNameOf(caption)).toContain('text-muted-foreground');

    const emphasized = selectables.find(node => node.props.children === 'src/a.ts:');
    const plain = selectables.find(node => node.props.children === '  Line 1: needle');
    expect(classNameOf(emphasized)).toContain('font-medium');
    expect(classNameOf(plain)).not.toContain('font-medium');

    const truncated = hosts(renderer, 'Text').find(
      node => node.props.children === 'common.truncated'
    );
    if (!truncated) {
      throw new Error('truncated marker not rendered');
    }
    expect((truncated.props as { accessibilityLabel?: string }).accessibilityLabel).toBe(
      'common.contentTruncated'
    );

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('renders caption and truncation marker for an empty virtualized row list', async () => {
    const renderer = await mount(
      createElement(ToolResultRows, {
        caption: 'No files found',
        rows: [],
        truncated: true,
        virtualized: true,
      })
    );

    expect(hosts(renderer, 'FlashList')).toHaveLength(1);
    expect(hosts(renderer, 'SelectableText')).toHaveLength(1);
    expect(hosts(renderer, 'Text').some(node => node.props.children === 'common.truncated')).toBe(
      true
    );

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('keys by index and tolerates undefined items after the rows shrink', async () => {
    const renderer = await mount(
      createElement(ToolResultRows, { rows: rows(5), virtualized: true })
    );
    const longList = listProps(renderer);
    expect(longList.keyExtractor(undefined, 4)).toBe('4');
    expect(longList.renderItem({ item: undefined, index: 4, target: 'Cell' })).toBeNull();

    await act(async () => {
      await Promise.resolve();
      renderer.update(createElement(ToolResultRows, { rows: rows(2), virtualized: true }));
    });
    const shortList = listProps(renderer);
    expect(shortList.data).toHaveLength(2);
    expect(shortList.keyExtractor(undefined, 4)).toBe('4');
    expect(shortList.renderItem({ item: undefined, index: 4, target: 'Cell' })).toBeNull();
    expect(hosts(renderer, 'SelectableText')).toHaveLength(2);

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('renders every row inline without FlashList in the default mode', async () => {
    const renderer = await mount(
      createElement(ToolResultRows, {
        caption: 'Found 500 files',
        rows: rows(500),
        truncated: true,
        header: createElement('Notice', { key: 'notice' }),
      })
    );

    expect(hosts(renderer, 'FlashList')).toHaveLength(0);
    expect(hosts(renderer, 'Notice')).toHaveLength(1);
    // Caption plus every row, rendered in a plain View for an inline parent
    // scroller rather than a nested unbounded FlashList.
    expect(hosts(renderer, 'SelectableText')).toHaveLength(501);
    expect(hosts(renderer, 'Text').some(node => node.props.children === 'common.truncated')).toBe(
      true
    );

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('renders an inline empty-result caption without FlashList', async () => {
    const renderer = await mount(
      createElement(ToolResultRows, {
        caption: 'No files found',
        rows: [],
      })
    );

    expect(hosts(renderer, 'FlashList')).toHaveLength(0);
    expect(
      hosts(renderer, 'SelectableText').some(node => node.props.children === 'No files found')
    ).toBe(true);

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });
});
