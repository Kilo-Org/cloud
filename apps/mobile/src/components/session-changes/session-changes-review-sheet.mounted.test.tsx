import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { SessionChangesReviewSheet } from '@/components/session-changes/session-changes-review-sheet';
import { isolateLtrBidiText } from '@/lib/bidi';
import { type SessionChangesDraft } from '@/lib/session-changes-review';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#888888' }),
}));

const DRAFT: SessionChangesDraft = {
  comments: [
    {
      id: 'comment-one',
      anchor: {
        capture: {
          userId: 'user-one',
          organizationId: undefined,
          workspaceScope: 'worktree:one',
          sourceCloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
          revision: 4,
          capturedAt: '2026-11-17T15:52:00.000Z',
          comparison: {
            baseRef: 'main',
            mergeBase: 'a'.repeat(40),
            head: 'b'.repeat(40),
          },
        },
        path: 'src/greet.ts',
        range: { side: 'additions', startLine: 2, endLine: 2 },
        quote: {
          source: 'saved-patch',
          lines: [{ lineNumber: 2, kind: 'addition', text: 'three\n' }],
        },
      },
      text: 'Keep this line.',
    },
  ],
};

const EMPTY_IDS: ReadonlySet<string> = new Set();

function sheetProps(overrides: Partial<Parameters<typeof SessionChangesReviewSheet>[0]> = {}) {
  return {
    visible: true,
    draft: DRAFT,
    verifyingCommentIds: EMPTY_IDS,
    unappliedCommentIds: EMPTY_IDS,
    unverifiedCommentIds: EMPTY_IDS,
    block: undefined,
    error: undefined,
    sending: false,
    onClose: vi.fn<() => void>(),
    onSend: vi.fn<() => void>(),
    onDiscard: vi.fn<() => void>(),
    onRemoveComment: vi.fn<() => void>(),
    onRetryVerification: vi.fn<() => void>(),
    ...overrides,
  };
}

function renderSheet(props = sheetProps()): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(SessionChangesReviewSheet, props));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function byTestID(
  renderer: TestRenderer.ReactTestRenderer,
  testID: string
): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(
    node => node.props.testID === testID && typeof node.type === 'string'
  );
}

describe('SessionChangesReviewSheet verification states', () => {
  it('renders file locations as a single left-to-right isolate', () => {
    const renderer = renderSheet();
    const location = renderer.root.findAll(
      node =>
        String(node.type) === 'Text' && node.props.children === isolateLtrBidiText('src/greet.ts:2')
    );
    expect(location).toHaveLength(1);
    renderer.unmount();
  });
  it('renders the settled state without verification indicators and allows sending', () => {
    const renderer = renderSheet();
    expect(byTestID(renderer, 'session-changes-review-verifying')).toEqual([]);
    expect(byTestID(renderer, 'session-changes-review-unapplied')).toEqual([]);
    expect(byTestID(renderer, 'session-changes-review-unverified')).toEqual([]);
    expect(byTestID(renderer, 'session-changes-review-retry-verification')).toEqual([]);
    const send = renderer.root.find(
      node => String(node.type) === 'Button' && node.props.testID === 'session-changes-review-send'
    );
    expect(send.props.disabled).toBe(false);
    renderer.unmount();
  });

  it('renders inline progress while comments are being checked and blocks sending', () => {
    const renderer = renderSheet(sheetProps({ verifyingCommentIds: new Set(['comment-one']) }));
    expect(byTestID(renderer, 'session-changes-review-verifying')).toHaveLength(1);
    expect(renderer.root.findAll(node => String(node.type) === 'ActivityIndicator')).toHaveLength(
      1
    );
    expect(byTestID(renderer, 'session-changes-review-comment-verifying')).toHaveLength(1);
    const send = renderer.root.find(
      node => String(node.type) === 'Button' && node.props.testID === 'session-changes-review-send'
    );
    expect(send.props.disabled).toBe(true);
    renderer.unmount();
  });

  it('marks unapplied comments in the row and summary and blocks sending', () => {
    const renderer = renderSheet(sheetProps({ unappliedCommentIds: new Set(['comment-one']) }));
    expect(byTestID(renderer, 'session-changes-review-unapplied')).toHaveLength(1);
    expect(byTestID(renderer, 'session-changes-review-comment-unapplied')).toHaveLength(1);
    expect(byTestID(renderer, 'session-changes-review-unapplied')[0]?.props.children).toBe(
      'agentChat.sessionChanges.unappliedSummary'
    );
    expect(byTestID(renderer, 'session-changes-review-unverified')).toEqual([]);
    const send = renderer.root.find(
      node => String(node.type) === 'Button' && node.props.testID === 'session-changes-review-send'
    );
    expect(send.props.disabled).toBe(true);
    renderer.unmount();
  });

  it('shows a retry action for unverified comments and invokes it', () => {
    const onRetryVerification = vi.fn<() => void>();
    const renderer = renderSheet(
      sheetProps({
        unverifiedCommentIds: new Set(['comment-one']),
        onRetryVerification,
      })
    );
    expect(byTestID(renderer, 'session-changes-review-unverified')).toHaveLength(1);
    expect(byTestID(renderer, 'session-changes-review-comment-unverified')).toHaveLength(1);
    const retry = byTestID(renderer, 'session-changes-review-retry-verification')[0];
    expect(retry).toBeDefined();
    act(() => {
      const onPress = retry?.props.onPress as (() => void) | undefined;
      onPress?.();
    });
    expect(onRetryVerification).toHaveBeenCalledTimes(1);
    const send = renderer.root.find(
      node => String(node.type) === 'Button' && node.props.testID === 'session-changes-review-send'
    );
    expect(send.props.disabled).toBe(true);
    renderer.unmount();
  });

  it('removes a comment through the row action', () => {
    const onRemoveComment = vi.fn<() => void>();
    const renderer = renderSheet(sheetProps({ onRemoveComment }));
    const remove = byTestID(renderer, 'session-changes-review-remove-comment')[0];
    act(() => {
      const onPress = remove?.props.onPress as (() => void) | undefined;
      onPress?.();
    });
    expect(onRemoveComment).toHaveBeenCalledWith('comment-one');
    renderer.unmount();
  });
});
