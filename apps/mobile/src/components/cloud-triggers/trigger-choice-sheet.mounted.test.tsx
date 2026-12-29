/**
 * The trigger choice sheet's list states: an in-flight read shows row
 * placeholders and a failed read shows a retry, so neither looks like an empty
 * list of choices.
 */

import { PortalHost } from '@rn-primitives/portal';
import { createElement, Fragment, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { TriggerChoiceSheet } from './trigger-choice-sheet';

vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('@/components/agents/session-page-sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    SessionPageSheet: ({ children }: { children?: ReactNode }) =>
      h('SessionPageSheet', null, children),
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: '' }));
vi.mock('@/lib/screen-insets', () => ({ useDetailScreenBottomPadding: () => 0 }));

const options = [
  { value: null, label: 'Automatic by repository' },
  { value: 'env-1', label: 'Production' },
];

async function renderSheet(props: Partial<Parameters<typeof TriggerChoiceSheet>[0]> = {}) {
  const view = await renderWithProviders(
    createElement(
      Fragment,
      null,
      createElement(TriggerChoiceSheet, {
        visible: true,
        title: 'Environment',
        options,
        selected: null,
        onSelect: () => undefined,
        onClose: () => undefined,
        ...props,
      }),
      createElement(PortalHost, null)
    )
  );
  await waitFor(
    () => view.renderer.root.findAll(node => Object.is(node.type, 'SheetHeader')).length > 0
  );
  return view;
}

describe('trigger choice sheet states', () => {
  it('shows skeleton rows and no choice rows while loading', async () => {
    const view = await renderSheet({ isLoading: true });
    try {
      const { root } = view.renderer;
      expect(root.findAll(node => Object.is(node.type, 'RowSkeleton')).length).toBeGreaterThan(0);
      expect(root.findAll(node => Object.is(node.type, 'ChoiceRow'))).toHaveLength(0);
      expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(0);
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });

  it('shows a retryable error instead of the choice rows when loading fails', async () => {
    const onRetry = vi.fn<() => void>();
    const view = await renderSheet({ isError: true, onRetry });
    try {
      const { root } = view.renderer;
      const [error] = root.findAll(node => Object.is(node.type, 'QueryError'));
      if (!error) {
        throw new Error('expected the failed list to render an error');
      }
      expect(root.findAll(node => Object.is(node.type, 'ChoiceRow'))).toHaveLength(0);
      expect(root.findAll(node => Object.is(node.type, 'RowSkeleton'))).toHaveLength(0);
      act(() => {
        (error.props.onRetry as () => void)();
      });
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });

  it('renders the choices and selects one once loaded', async () => {
    const onSelect = vi.fn<(value: string | null) => void>();
    const view = await renderSheet({ onSelect });
    try {
      const { root } = view.renderer;
      const rows = root.findAll(node => Object.is(node.type, 'ChoiceRow'));
      expect(rows).toHaveLength(options.length);
      const row = rows[1];
      if (!row) {
        throw new Error('expected the second choice row');
      }
      act(() => {
        (row.props.onPress as () => void)();
      });
      expect(onSelect).toHaveBeenCalledWith('env-1');
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });

  it('renders provider groups after the top choices and keeps disabled rows inert', async () => {
    const onSelect = vi.fn<(value: string | null) => void>();
    const onClose = vi.fn<() => void>();
    const view = await renderSheet({
      options: [{ value: null, label: 'Automatic' }],
      groups: [
        {
          title: 'AWS EC2',
          options: [
            { value: 'aws-ec2-8g', label: '2 vCPU · 8 GiB' },
            { value: 'aws-ec2-4g', label: '2 vCPU · 4 GiB', disabled: true },
          ],
        },
      ],
      trailingOptions: [
        {
          value: 'isolated-standard',
          label: 'Dedicated Standard (legacy) (unavailable)',
          disabled: true,
        },
      ],
      onSelect,
      onClose,
    });
    try {
      const { root } = view.renderer;
      const [section] = root.findAll(node => Object.is(node.type, 'Section'));
      expect(section?.props.label).toBe('AWS EC2');
      const rows = root.findAll(node => Object.is(node.type, 'ChoiceRow'));
      expect(rows.map(row => row.props.label)).toEqual([
        'Automatic',
        '2 vCPU · 8 GiB',
        '2 vCPU · 4 GiB',
        'Dedicated Standard (legacy) (unavailable)',
      ]);
      expect(rows[2]?.props.disabled).toBe(true);
      expect(rows[3]?.props.disabled).toBe(true);
      const row = rows[2];
      if (!row) {
        throw new Error('expected the disabled choice row');
      }
      act(() => {
        const result = (row.props.onPress as () => boolean)();
        expect(result).toBe(false);
      });
      expect(onSelect).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });
});
