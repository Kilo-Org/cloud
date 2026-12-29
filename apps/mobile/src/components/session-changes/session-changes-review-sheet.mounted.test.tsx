import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { SessionChangesReviewSheet } from '@/components/session-changes/session-changes-review-sheet';
import {
  type SessionChangesDestination,
  type SessionChangesDraft,
  type SessionChangesReviewDestinationPicker,
} from '@/lib/session-changes-review';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ COMPACT_CONTROL_HIT_SLOP_DP: 0 }));
vi.mock('@/lib/bidi', () => ({ isolateLtrBidiText: (value: string) => value }));

const SOURCE: SessionChangesDestination = {
  sessionId: 'ses-source',
  cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
  title: 'Source chat',
};

const TARGET: SessionChangesDestination = {
  sessionId: 'ses-target',
  cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000002',
  title: 'Target chat',
};

const DRAFT = {
  comments: [
    {
      id: 'comment-one',
      text: 'Keep this guarded.',
      anchor: {
        path: 'src/app.ts',
        range: { side: 'additions', startLine: 1, endLine: 1 },
        quote: { lines: [{ text: 'const a = 1;\n' }] },
      },
    },
  ],
} as unknown as SessionChangesDraft;

function picker(
  overrides: Partial<SessionChangesReviewDestinationPicker> = {}
): SessionChangesReviewDestinationPicker {
  return {
    selected: SOURCE,
    options: [SOURCE, TARGET],
    currentSessionId: SOURCE.sessionId,
    isLoading: false,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    locked: false,
    onSelect: vi.fn<(destination: SessionChangesDestination) => void>(),
    onRetry: vi.fn<() => void>(),
    onLoadMore: vi.fn<() => void>(),
    ...overrides,
  };
}

function renderSheet(overrides: Partial<Parameters<typeof SessionChangesReviewSheet>[0]> = {}) {
  const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(SessionChangesReviewSheet, {
        visible: true,
        draft: DRAFT,
        commentStatuses: new Map(),
        block: undefined,
        error: undefined,
        sending: false,
        destinationPicker: picker(),
        onClose: vi.fn<() => void>(),
        onSend: vi.fn<() => void>(),
        onDiscard: vi.fn<() => void>(),
        onRemoveComment: vi.fn<(id: string) => void>(),
        onRetryVerification: vi.fn<() => void>(),
        ...overrides,
      })
    );
  });
  const renderer = ref.current;
  if (renderer === null) {
    throw new Error('sheet did not render');
  }
  return renderer;
}

function visibleSheets(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(
    node => Object.is(node.type, 'Sheet') && node.props.visible === true
  );
}

describe('SessionChangesReviewSheet destination chooser', () => {
  it('shows skeleton rows while destinations load', () => {
    const renderer = renderSheet({
      destinationPicker: picker({ isLoading: true, options: [] }),
    });
    try {
      expect(
        renderer.root.findAll(node => Object.is(node.type, 'RowSkeleton')).length
      ).toBeGreaterThan(0);
      expect(renderer.root.findAll(node => Object.is(node.type, 'ChoiceRow'))).toHaveLength(0);
      expect(renderer.root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(0);
    } finally {
      act(() => {
        renderer.unmount();
      });
    }
  });

  it('shows an empty state with no selectable rows', () => {
    const renderer = renderSheet({
      destinationPicker: picker({ options: [] }),
    });
    try {
      expect(
        renderer.root.findAll(
          node => node.props.testID === 'session-changes-review-destinations-empty'
        )
      ).not.toHaveLength(0);
      expect(renderer.root.findAll(node => Object.is(node.type, 'ChoiceRow'))).toHaveLength(0);
    } finally {
      act(() => {
        renderer.unmount();
      });
    }
  });

  it('renders a retryable error for a failed destination read', () => {
    const onRetry = vi.fn<() => void>();
    const renderer = renderSheet({
      destinationPicker: picker({ isError: true, options: [], onRetry }),
    });
    try {
      const [error] = renderer.root.findAll(node => Object.is(node.type, 'QueryError'));
      if (!error) {
        throw new Error('expected destination read error');
      }
      act(() => {
        (error.props.onRetry as () => void)();
      });
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(renderer.root.findAll(node => Object.is(node.type, 'ChoiceRow'))).toHaveLength(0);
    } finally {
      act(() => {
        renderer.unmount();
      });
    }
  });

  it('opens the picker, selects a destination, and loads further pages', () => {
    const onSelect = vi.fn<(destination: SessionChangesDestination) => void>();
    const onLoadMore = vi.fn<() => void>();
    const renderer = renderSheet({
      destinationPicker: picker({ onSelect, onLoadMore, hasNextPage: true }),
    });
    try {
      expect(visibleSheets(renderer)).toHaveLength(1);
      const trigger = renderer.root.findByProps({
        testID: 'session-changes-review-destination',
      });
      act(() => {
        (trigger.props.onPress as () => void)();
      });
      expect(visibleSheets(renderer)).toHaveLength(2);

      const rows = renderer.root.findAll(node => Object.is(node.type, 'ChoiceRow'));
      expect(rows).toHaveLength(2);
      const targetRow = rows.find(
        row => row.props.testID === 'session-changes-review-destination-ses-target'
      );
      if (!targetRow) {
        throw new Error('expected target row');
      }
      act(() => {
        (targetRow.props.onPress as () => void)();
      });
      expect(onSelect).toHaveBeenCalledWith(TARGET);
      expect(visibleSheets(renderer)).toHaveLength(1);

      const more = renderer.root.findByProps({
        testID: 'session-changes-review-destinations-more',
      });
      act(() => {
        (more.props.onPress as () => void)();
      });
      expect(onLoadMore).toHaveBeenCalledTimes(1);
    } finally {
      act(() => {
        renderer.unmount();
      });
    }
  });

  it('locks the destination control while a send is unconfirmed', () => {
    const renderer = renderSheet({
      destinationPicker: picker({ locked: true }),
    });
    try {
      const trigger = renderer.root.findByProps({
        testID: 'session-changes-review-destination',
      });
      expect(trigger.props.disabled).toBe(true);
      expect(
        renderer.root.findAll(
          node => node.props.testID === 'session-changes-review-destination-locked'
        )
      ).not.toHaveLength(0);
      for (const row of renderer.root.findAll(node => Object.is(node.type, 'ChoiceRow'))) {
        expect(row.props.disabled).toBe(true);
      }
      const send = renderer.root.findByProps({ testID: 'session-changes-review-send' });
      const sendDisabled = send.props.disabled as boolean | undefined;
      expect(typeof sendDisabled).toBe('boolean');
    } finally {
      act(() => {
        renderer.unmount();
      });
    }
  });

  it('disables send when no destination is selected', () => {
    const renderer = renderSheet({
      destinationPicker: picker({ selected: null }),
    });
    try {
      const send = renderer.root.findByProps({ testID: 'session-changes-review-send' });
      expect(send.props.disabled).toBe(true);
    } finally {
      act(() => {
        renderer.unmount();
      });
    }
  });
});
