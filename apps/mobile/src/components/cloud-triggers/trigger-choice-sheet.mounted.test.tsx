/**
 * The trigger form's option picker states: its rows when the list loaded, its
 * pending placeholders while the deferred read runs, and the retryable failure
 * row when that read fails.
 */

import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { renderWithProviders } from '@/test/render-with-providers';

import { type TriggerChoice, TriggerChoiceSheet } from './trigger-choice-sheet';

vi.mock('react-native', () => ({ ScrollView: 'ScrollView' }));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/lib/screen-insets', () => ({ useDetailScreenBottomPadding: () => 0 }));

const OPTIONS: readonly TriggerChoice[] = [
  { value: null, label: 'Automatic' },
  { value: 'env-1', label: 'Production' },
];

function mount(overrides: Partial<Parameters<typeof TriggerChoiceSheet>[0]> = {}) {
  return renderWithProviders(
    createElement(TriggerChoiceSheet, {
      visible: true,
      title: 'Environment',
      options: OPTIONS,
      selected: null,
      onSelect: vi.fn<() => void>(),
      onClose: vi.fn<() => void>(),
      ...overrides,
    })
  );
}

describe('trigger choice sheet states', () => {
  it('lists the options when the read has settled', async () => {
    const view = await mount();
    try {
      const rows = view.renderer.root.findAll(node => String(node.type) === 'ChoiceRow');
      expect(rows.map(row => row.props.label)).toEqual(['Automatic', 'Production']);
      expect(view.renderer.root.findAll(node => String(node.type) === 'RowSkeleton')).toHaveLength(
        0
      );
      expect(view.renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(
        0
      );
    } finally {
      view.unmount();
    }
  });

  it('shows placeholder rows instead of options while the read is pending', async () => {
    const view = await mount({ isLoading: true });
    try {
      expect(view.renderer.root.findAll(node => String(node.type) === 'RowSkeleton')).toHaveLength(
        3
      );
      expect(view.renderer.root.findAll(node => String(node.type) === 'ChoiceRow')).toHaveLength(0);
      expect(view.renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(
        0
      );
    } finally {
      view.unmount();
    }
  });

  it('shows a retryable failure instead of options when the read fails', async () => {
    const onRetry = vi.fn<() => void>();
    const view = await mount({
      isError: true,
      onRetry,
      isRetrying: true,
      errorTitle: 'Could not load environments',
    });
    try {
      const [failure] = view.renderer.root.findAll(node => String(node.type) === 'QueryError');
      if (!failure) {
        throw new Error('expected the failure state');
      }
      expect(failure.props.title).toBe('Could not load environments');
      expect(failure.props.isRetrying).toBe(true);
      expect(failure.props.compact).toBe(true);
      expect(failure.props.placement).toBe('top');
      expect(view.renderer.root.findAll(node => String(node.type) === 'ChoiceRow')).toHaveLength(0);
      expect(view.renderer.root.findAll(node => String(node.type) === 'RowSkeleton')).toHaveLength(
        0
      );

      (failure.props.onRetry as () => void)();
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
    }
  });

  it('keeps the failure row up while the read retries with no data yet', async () => {
    const view = await mount({ isLoading: true, isError: true, onRetry: vi.fn<() => void>() });
    try {
      expect(view.renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(
        1
      );
      expect(view.renderer.root.findAll(node => String(node.type) === 'RowSkeleton')).toHaveLength(
        0
      );
    } finally {
      view.unmount();
    }
  });
});
