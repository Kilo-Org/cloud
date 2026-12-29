/* eslint-disable typescript-eslint/no-deprecated -- DOM-free mounted React Native layout regression tests. */
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SWITCH_HOST_CLASS } from '@/lib/a11y/tap-target';
import { act, TestRenderer } from '@/test/renderer';

import { ROW_FRAME_CLASS, ROW_TILE_CLASS } from './row-frame';
import { RowSkeleton, SwitchPlaceholder } from './row-skeleton';

vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
// The frame constants are the point of this test; only its module's leaf
// dependencies are stubbed, so the skeleton is checked against the real one.
vi.mock('@/components/ui/icon-tile', () => ({ IconTile: 'IconTile' }));
vi.mock('@/components/ui/icons', () => ({}));
vi.mock('@/components/ui/directional-icons', () => ({}));
vi.mock('@/components/ui/row-check', () => ({ RowCheck: 'RowCheck' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/switch', () => ({ Switch: 'Switch' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderSkeleton(props: Readonly<Record<string, unknown>>) {
  act(() => {
    const element = createElement(RowSkeleton, props);
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('Missing RowSkeleton renderer');
  }
  return renderer.root;
}

function classesOf(node: TestRenderer.ReactTestInstance): string[] {
  return String(node.props.className ?? '').split(' ');
}

function skeletons(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAllByType('Skeleton' as never);
}

/** The skeleton's own frame: the outermost element carrying the row padding. */
function frameOf(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  return root.find(node => classesOf(node).includes('py-3'));
}

function first(node: TestRenderer.ReactTestInstance | undefined): TestRenderer.ReactTestInstance {
  if (node === undefined) {
    throw new Error('Missing node');
  }
  return node;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('RowSkeleton', () => {
  it('renders the row frame it stands in for', () => {
    const classes = classesOf(frameOf(renderSkeleton({})));

    for (const name of ROW_FRAME_CLASS.split(' ')) {
      expect(classes).toContain(name);
    }
    expect(classes.some(name => name.startsWith('border-'))).toBe(false);
  });

  it('reserves the leading tile at the tile primitive size', () => {
    const bars = skeletons(renderSkeleton({ tile: true }));

    expect(classesOf(first(bars[0]))).toEqual(expect.arrayContaining(ROW_TILE_CLASS.split(' ')));
    expect(skeletons(renderSkeleton({}))).toHaveLength(1);
  });

  it('reserves two text lines for a row with a subtitle', () => {
    expect(skeletons(renderSkeleton({ subtitle: true }))).toHaveLength(2);
    expect(skeletons(renderSkeleton({}))).toHaveLength(1);
  });

  it('takes an explicit line count for a two-line row', () => {
    expect(skeletons(renderSkeleton({ lines: 2 }))).toHaveLength(2);
    expect(skeletons(renderSkeleton({ lines: 3 }))).toHaveLength(3);
  });

  it('reserves the compact trailing icon target', () => {
    const bars = skeletons(renderSkeleton({ trailingControl: true }));
    const control = bars.at(-1);

    expect(classesOf(first(control))).toEqual(
      expect.arrayContaining(['h-[32px]', 'w-[32px]', 'shrink-0'])
    );
  });

  it('reserves the 14pt disclosure chevron a navigation row ends in', () => {
    const bars = skeletons(renderSkeleton({ trailing: 'chevron' }));
    const chevron = first(bars.at(-1));

    expect(classesOf(first(chevron))).toEqual(expect.arrayContaining(['h-4', 'w-4', 'shrink-0']));
  });

  it('reserves the footer column and its caption pill line', () => {
    const root = renderSkeleton({
      tile: true,
      subtitle: true,
      lines: 3,
      rowFrame: true,
      trailing: 'chevron',
      footer: true,
    });
    const frame = classesOf(frameOf(root));

    expect(frame).toEqual(expect.arrayContaining(['min-h-[48px]', 'px-4', 'py-3']));
    expect(frame).not.toContain('flex-row');
    const bars = skeletons(root);
    // Leading tile, title, two subtitle lines, the 14pt chevron, and the footer pill.
    expect(bars).toHaveLength(6);
    expect(classesOf(first(bars.at(-1)))).toEqual(
      expect.arrayContaining(['h-5', 'rounded-full', 'bg-muted-soft'])
    );
    expect(classesOf(first(first(bars.at(-1)).parent ?? undefined))).toEqual(
      expect.arrayContaining(['mt-2', 'flex-row'])
    );
  });

  it('reserves the switch a preference row ends in, on the loaded control frame', () => {
    const root = renderSkeleton({ trailing: 'switch' });
    const toggle = first(skeletons(root).at(-1));
    const host = first(toggle.parent ?? undefined);

    expect(classesOf(toggle)).toEqual(
      expect.arrayContaining(['h-[31px]', 'rounded-full', 'shrink-0'])
    );
    // A loaded switch row is 48pt because its 44pt node cancels the row's
    // overhang; a pill hosted without that cancel would set a 52pt row.
    expect(classesOf(host)).toEqual(expect.arrayContaining(SWITCH_HOST_CLASS.split(' ')));
  });

  it('paints the switch pill inside the host the loaded control occupies', () => {
    act(() => {
      renderer = TestRenderer.create(createElement(SwitchPlaceholder, {}));
    });
    const host = first(renderer?.root).findByType('View' as never);
    const [pill] = skeletons(host);

    expect(classesOf(host)).toEqual(expect.arrayContaining(SWITCH_HOST_CLASS.split(' ')));
    expect(skeletons(host)).toHaveLength(1);
    expect(classesOf(first(pill))).toEqual(
      expect.arrayContaining(['h-[31px]', 'w-[51px]', 'rounded-full'])
    );
  });

  it('stacks the leading cell above the text block in a narrow window', () => {
    const classes = classesOf(
      frameOf(renderSkeleton({ stack: true, tile: true, trailingControl: true }))
    );

    expect(classes).toEqual(expect.arrayContaining(['min-h-[48px]', 'gap-2', 'px-4', 'py-3']));
    expect(classes).not.toContain('flex-row');
  });

  it('holds the loaded line heights, so the hand-off never shifts the row', () => {
    const [title, subtitle] = skeletons(renderSkeleton({ lines: 2 }));

    // `text-sm` is 17.5pt tall and `text-xs` 14pt.
    expect(classesOf(first(title))).toEqual(expect.arrayContaining(['h-5', 'bg-muted-soft']));
    expect(classesOf(first(subtitle))).toEqual(expect.arrayContaining(['h-4', 'bg-muted-soft']));
  });

  it('keeps the flat-list session shape', () => {
    const root = renderSkeleton({ variant: 'session', last: false });
    const classes = classesOf(frameOf(root));

    expect(classes).toEqual(expect.arrayContaining(['flex-row', 'px-4', 'py-3']));
    // The strip, the eyebrow, the title and the meta bar.
    expect(skeletons(root)).toHaveLength(3);
  });

  it('keeps main’s one-step line gap unless the row it becomes is a measured RowFrame', () => {
    // `RowFrame`'s subtitle carries its own `mt-0.5` (1.75 pt), so a placeholder
    // for one only reserves that row's height when it asks for `rowFrame`. Every
    // other placeholder — the Act-first finding row, the invoice, notification
    // and credit-history rows — keeps the `gap-1` those loaded rows use.
    const gapOf = (classes: string[]): string => {
      const gap = classes.find(token => token.startsWith('gap-'));
      if (gap === undefined) {
        throw new Error('placeholder row has no column gap');
      }
      return gap;
    };
    const columnOf = (props: Readonly<Record<string, unknown>>): string[] => {
      const [title] = skeletons(renderSkeleton(props));
      const column = first(title).parent;
      if (column === null) {
        throw new Error('placeholder row has no text column');
      }
      return classesOf(column);
    };

    expect(gapOf(columnOf({ lines: 2 }))).toBe('gap-1');
    expect(gapOf(columnOf({ lines: 2, rowFrame: true }))).toBe('gap-0.5');
  });
});
