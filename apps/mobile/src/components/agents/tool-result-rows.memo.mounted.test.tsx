import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildResultRowsModel, type ResultRow } from './tool-list-model';
import { ToolResultRows } from './tool-result-rows';

const { renderCount, WINDOW_SIZE } = vi.hoisted(() => ({
  renderCount: { value: 0 },
  WINDOW_SIZE: 8,
}));

type FlashListProps = {
  data?: readonly ResultRow[];
  keyExtractor?: (item: ResultRow | undefined, index: number | undefined) => string;
  renderItem?: (info: { item: ResultRow | undefined; index: number }) => ReactNode;
  ListHeaderComponent?: ReactNode;
  ListFooterComponent?: ReactNode;
};

vi.mock('@shopify/flash-list', async () => {
  const { createElement: create, Fragment: F } = await import('react');
  return {
    FlashList: (props: FlashListProps) =>
      create(
        'FlashList',
        props,
        props.ListHeaderComponent,
        ...(props.data ?? [])
          .slice(0, WINDOW_SIZE)
          .map((item, index) =>
            create(
              F,
              { key: props.keyExtractor?.(item, index) ?? index },
              props.renderItem?.({ item, index }) ?? null
            )
          ),
        props.ListFooterComponent
      ),
  };
});
vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/components/ui/selectable-text', async () => {
  const { createElement: create } = await import('react');
  return {
    SelectableText: (props: { children?: string; className?: string }) => {
      renderCount.value += 1;
      return create('SelectableText', props);
    },
  };
});
vi.mock('@/components/ui/text', async () => {
  const { createContext } = await import('react');
  return {
    Text: 'Text',
    TextClassContext: createContext<string | undefined>(undefined),
  };
});

type ParentProps = {
  caption?: string;
  rows: readonly ResultRow[];
  truncated?: boolean;
};

function Parent(props: ParentProps) {
  return createElement(ToolResultRows, props);
}

const initialRows: ResultRow[] = [
  { text: 'src/index.ts:', emphasis: true },
  { text: '  matched line', emphasis: false },
];

function mount(props: ParentProps) {
  const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    ref.current = TestRenderer.create(createElement(Parent, props));
  });
  const renderer = ref.current;
  if (renderer === null) {
    throw new Error('ToolResultRows did not render');
  }
  return renderer;
}

beforeEach(() => {
  renderCount.value = 0;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('ToolResultRows memo boundary', () => {
  it('skips re-rendering SelectableText rows when props are unchanged', () => {
    const props: ParentProps = { caption: 'Found 2 matches', rows: initialRows, truncated: true };
    const renderer = mount(props);
    expect(renderCount.value).toBe(3);
    expect(renderer.root.findAllByType('SelectableText' as never)).toHaveLength(3);

    act(() => {
      renderer.update(createElement(Parent, props));
    });
    act(() => {
      renderer.update(createElement(Parent, props));
    });

    expect(renderCount.value).toBe(3);
    expect(renderer.toJSON()).toBeTruthy();
  });

  it('re-renders and displays updated rows for a new array', () => {
    const renderer = mount({ caption: 'Found 2 matches', rows: initialRows });
    expect(renderCount.value).toBe(3);

    const nextRows: ResultRow[] = [{ text: 'next/file.ts:', emphasis: true }];
    act(() => {
      renderer.update(createElement(Parent, { caption: 'Found 2 matches', rows: nextRows }));
    });

    expect(renderCount.value).toBe(5);
    const rows = renderer.root.findAllByType('SelectableText' as never);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.props.children).toBe('next/file.ts:');
    expect(rows[1]?.props.className).toContain('font-medium');
  });

  it('re-renders when the caption changes', () => {
    const renderer = mount({ caption: 'Found 2 matches', rows: initialRows });
    expect(renderCount.value).toBe(3);

    act(() => {
      renderer.update(createElement(Parent, { caption: 'Found 3 matches', rows: initialRows }));
    });

    expect(renderCount.value).toBe(6);
    const texts = renderer.root.findAllByType('SelectableText' as never);
    expect(texts[0]?.props.children).toBe('Found 3 matches');
  });

  it('re-renders and shows the truncation marker when truncated changes', () => {
    const renderer = mount({ caption: 'Found 2 matches', rows: initialRows });
    expect(renderCount.value).toBe(3);
    expect(renderer.root.findAllByType('Text' as never)).toHaveLength(0);

    act(() => {
      renderer.update(
        createElement(Parent, { caption: 'Found 2 matches', rows: initialRows, truncated: true })
      );
    });

    expect(renderCount.value).toBe(6);
    const marker = renderer.root.findByType('Text' as never);
    expect(marker.props.accessibilityLabel).toBe('common.contentTruncated');
    expect(marker.props.children).toBe('common.truncated');
  });

  it('mounts only the viewport window for a capped 500-row result', () => {
    const output = Array.from({ length: 600 }, (_, index) => `src/file-${index}.ts`).join('\n');
    const model = buildResultRowsModel(output, 'list');
    expect(model.rows).toHaveLength(500);

    const renderer = mount({ rows: model.rows });

    expect(renderer.root.findAllByType('SelectableText' as never)).toHaveLength(WINDOW_SIZE);
    const list = renderer.root.findByType('FlashList' as never);
    expect((list.props as FlashListProps).data).toHaveLength(500);
  });
});
