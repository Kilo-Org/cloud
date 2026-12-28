import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ReactI18next from 'react-i18next';
import { i18n } from '@/i18n';
import { ReviewEventChips } from './review-event-chips';

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => {
      const instance = actual.getI18n();
      return { t: instance.t.bind(instance), i18n: instance };
    },
  };
});

const haptics = vi.hoisted(() => ({ selectionHaptic: vi.fn() }));
vi.mock('@/lib/haptics', () => haptics);
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: 'RadioGroup',
  radioItemA11y: ({
    label,
    checked,
    disabled,
  }: {
    label: string;
    checked: boolean;
    disabled?: boolean;
  }) => ({
    accessibilityRole: 'radio',
    accessibilityLabel: label,
    accessibilityState: { checked, disabled },
  }),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ COMPACT_H11_HIT_SLOP_DP: 8 }));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(' '),
}));

function renderChips(props: {
  value?: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  disabled?: boolean;
  onChange?: (next: string) => void;
  events?: readonly ('approve' | 'request_changes' | 'comment')[];
}): TestRenderer.ReactTestRenderer {
  let renderer: TestRenderer.ReactTestRenderer | null = null;
  act(() => {
    renderer = TestRenderer.create(
      createElement(ReviewEventChips, {
        value: props.value ?? 'COMMENT',
        disabled: props.disabled ?? false,
        onChange:
          props.onChange ??
          (() => {
            // noop
          }),
        ...(props.events === undefined ? {} : { events: props.events }),
      })
    );
  });
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition -- the act() callback runs synchronously; this narrows the definite assignment
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}

function pressables(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(node => (node.type as string) === 'Pressable');
}

function labels(renderer: TestRenderer.ReactTestRenderer): string[] {
  return pressables(renderer).map(node => node.props.accessibilityLabel as string);
}

const COMMENT = i18n.t('prReview.eventChips.comment');
const REQUEST_CHANGES = i18n.t('prReview.eventChips.requestChanges');
const APPROVE = i18n.t('common.approve');

beforeEach(() => {
  haptics.selectionHaptic.mockReset();
});

describe('ReviewEventChips', () => {
  it('renders Comment, Request changes, Approve by default with comment checked', () => {
    const renderer = renderChips({});
    const items = pressables(renderer);
    expect(labels(renderer)).toEqual([COMMENT, REQUEST_CHANGES, APPROVE]);
    expect(items.map(node => node.props.accessibilityState)).toEqual([
      { checked: true, disabled: false },
      { checked: false, disabled: false },
      { checked: false, disabled: false },
    ]);
    renderer.unmount();
  });

  it('renders supplied provider events in supplied order and handles an empty list', () => {
    const renderer = renderChips({ events: ['approve', 'comment'] });
    expect(labels(renderer)).toEqual([APPROVE, COMMENT]);
    act(() => {
      renderer.update(
        createElement(ReviewEventChips, {
          value: 'APPROVE',
          disabled: false,
          onChange: () => {
            // noop
          },
          events: [],
        })
      );
    });
    expect(labels(renderer)).toEqual([]);
    renderer.unmount();
  });

  it('reports the canonical event and fires selection haptic on press', () => {
    const onChange = vi.fn((_next: string) => {
      // noop
    });
    const renderer = renderChips({ value: 'COMMENT', onChange });
    const requestChanges = pressables(renderer)[1];
    if (!requestChanges) {
      throw new Error('Expected a Request changes chip');
    }
    act(() => {
      (requestChanges.props.onPress as () => void)();
    });
    expect(haptics.selectionHaptic).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('REQUEST_CHANGES');
    renderer.unmount();
  });

  it('disables every chip and exposes the disabled accessibility state', () => {
    const renderer = renderChips({ disabled: true });
    const items = pressables(renderer);
    expect(items.map(node => node.props.disabled)).toEqual([true, true, true]);
    expect(
      items.map(node => (node.props.accessibilityState as { disabled?: boolean }).disabled)
    ).toEqual([true, true, true]);
    renderer.unmount();
  });
});
