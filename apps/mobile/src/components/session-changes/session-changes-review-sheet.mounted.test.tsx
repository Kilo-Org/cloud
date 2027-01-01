import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  sessionChangesAnchorForLine,
  type SessionChangesCommentStatus,
  type SessionChangesDraft,
  type SessionChangesReviewBlock,
} from '@/lib/session-changes-review';
import {
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

import { SessionChangesReviewSheet } from './session-changes-review-sheet';

const platform = vi.hoisted(() => ({ os: 'ios' as string }));
const announceForA11y = vi.hoisted(() => vi.fn<(message: string) => void>());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  Platform: {
    get OS() {
      return platform.os;
    },
  },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const CAPTURE: WorktreeReviewCapture = {
  userId: 'fixture-user',
  organizationId: undefined,
  workspaceScope: 'worktree:fixture',
  sourceCloudAgentSessionId: 'workspace_fixture',
  revision: 2,
  capturedAt: '2026-11-12T10:00:00.000Z',
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
};

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
  ' const d = 5;',
  '',
].join('\n');

function buildComment(id: string, lineNumber: number, text: string): WorktreeReviewComment {
  const anchored = sessionChangesAnchorForLine({
    capture: CAPTURE,
    path: 'src/app.ts',
    patch: PATCH,
    line: { side: 'additions', lineNumber },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return { id, anchor: anchored.anchor, text };
}

const mounted: TestRenderer.ReactTestRenderer[] = [];

afterEach(() => {
  act(() => {
    for (const renderer of mounted.splice(0)) {
      renderer.unmount();
    }
  });
  announceForA11y.mockReset();
});

const DRAFT: SessionChangesDraft = {
  comments: [
    buildComment('comment-verifying', 2, 'Keep this branch guarded.'),
    buildComment('comment-unapplied', 3, 'Use the shared helper here.'),
    buildComment('comment-unverified', 4, 'Keep this path isolated.'),
  ],
};

function createSheetElement({
  commentStatuses = new Map(),
  block,
  error,
}: {
  commentStatuses?: ReadonlyMap<string, SessionChangesCommentStatus>;
  block?: SessionChangesReviewBlock;
  error?: string;
} = {}) {
  const noop = () => undefined;
  return createElement(SessionChangesReviewSheet, {
    visible: true,
    draft: DRAFT,
    commentStatuses,
    block,
    error,
    sending: false,
    onClose: noop,
    onSend: noop,
    onDiscard: noop,
    onRemoveComment: noop,
    onRetryVerification: noop,
  });
}

async function renderSheet(options: Parameters<typeof createSheetElement>[0] = {}) {
  const holder: { renderer?: TestRenderer.ReactTestRenderer } = {};
  await act(() => {
    holder.renderer = TestRenderer.create(createSheetElement(options));
  });
  const renderer = holder.renderer;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}

function byTestId(renderer: TestRenderer.ReactTestRenderer, testID: string) {
  const node = renderer.root.findAll(instance => instance.props.testID === testID)[0];
  if (!node) {
    throw new Error(`missing node ${testID}`);
  }
  return node;
}

const ALL_COMMENT_STATUSES = new Map<string, SessionChangesCommentStatus>([
  ['comment-verifying', 'verifying'],
  ['comment-unapplied', 'unapplied'],
  ['comment-unverified', 'unverified'],
]);

const BLOCKING_STATUSES = new Map<string, SessionChangesCommentStatus>([
  ['comment-unapplied', 'unapplied'],
  ['comment-unverified', 'unverified'],
]);

describe('SessionChangesReviewSheet accessibility announcements', () => {
  it('marks comment verification statuses as polite live regions on Android', async () => {
    platform.os = 'android';
    const renderer = await renderSheet({ commentStatuses: ALL_COMMENT_STATUSES });

    for (const status of ['verifying', 'unapplied', 'unverified']) {
      const node = byTestId(renderer, `session-changes-review-comment-${status}-${status}`);
      expect(node.props.accessibilityLiveRegion).toBe('polite');
    }
    expect(announceForA11y).not.toHaveBeenCalled();
  });

  it('announces comment verification statuses imperatively on iOS', async () => {
    platform.os = 'ios';
    const renderer = await renderSheet({ commentStatuses: ALL_COMMENT_STATUSES });

    for (const status of ['verifying', 'unapplied', 'unverified']) {
      const node = byTestId(renderer, `session-changes-review-comment-${status}-${status}`);
      expect(node.props.accessibilityLiveRegion).toBeUndefined();
    }
    expect(announceForA11y).toHaveBeenCalledTimes(3);
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.commentVerifying');
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.commentUnapplied');
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.commentUnverified');
  });

  it('announces a comment status transition once on iOS', async () => {
    platform.os = 'ios';
    const renderer = await renderSheet({
      commentStatuses: new Map<string, SessionChangesCommentStatus>([
        ['comment-verifying', 'verifying'],
      ]),
    });
    expect(announceForA11y).toHaveBeenCalledTimes(1);
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.commentVerifying');
    announceForA11y.mockClear();

    await act(() => {
      renderer.update(
        createSheetElement({
          commentStatuses: new Map<string, SessionChangesCommentStatus>([
            ['comment-verifying', 'unverified'],
          ]),
        })
      );
    });
    expect(announceForA11y).toHaveBeenCalledTimes(1);
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.commentUnverified');

    await act(() => {
      renderer.update(
        createSheetElement({
          commentStatuses: new Map<string, SessionChangesCommentStatus>([
            ['comment-verifying', 'unverified'],
          ]),
        })
      );
    });
    expect(announceForA11y).toHaveBeenCalledTimes(1);
  });

  it('announces blocking warnings as polite alerts on Android', async () => {
    platform.os = 'android';
    const renderer = await renderSheet({ commentStatuses: BLOCKING_STATUSES });

    for (const testID of [
      'session-changes-review-blocking-unapplied',
      'session-changes-review-blocking-unverified',
    ]) {
      const node = byTestId(renderer, testID);
      expect(node.props.accessibilityRole).toBe('alert');
      expect(node.props.accessibilityLiveRegion).toBe('polite');
    }
    expect(announceForA11y).not.toHaveBeenCalled();
    expect(byTestId(renderer, 'session-changes-review-send').props.disabled).toBe(true);
  });

  it('announces blocking warnings imperatively on iOS', async () => {
    platform.os = 'ios';
    const renderer = await renderSheet({
      commentStatuses: new Map<string, SessionChangesCommentStatus>([
        ['missing-comment-a', 'unapplied'],
        ['missing-comment-b', 'unverified'],
      ]),
    });

    for (const testID of [
      'session-changes-review-blocking-unapplied',
      'session-changes-review-blocking-unverified',
    ]) {
      const node = byTestId(renderer, testID);
      expect(node.props.accessibilityRole).toBe('alert');
      expect(node.props.accessibilityLiveRegion).toBeUndefined();
    }
    expect(announceForA11y).toHaveBeenCalledTimes(2);
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.commentsNotApplied');
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.commentsUnverified');
  });

  it('does not repeat aggregate blocking warnings when opening with comment statuses on iOS', async () => {
    platform.os = 'ios';
    await renderSheet({ commentStatuses: BLOCKING_STATUSES });

    expect(announceForA11y).toHaveBeenCalledTimes(2);
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.commentUnapplied');
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.commentUnverified');
    expect(announceForA11y).not.toHaveBeenCalledWith('agentChat.sessionChanges.commentsNotApplied');
    expect(announceForA11y).not.toHaveBeenCalledWith('agentChat.sessionChanges.commentsUnverified');
  });

  it('announces the block reason and send error as alerts on Android', async () => {
    platform.os = 'android';
    const renderer = await renderSheet({
      block: { kind: 'read-only' },
      error: 'Could not send the review.',
    });

    const block = byTestId(renderer, 'session-changes-review-block');
    expect(block.props.accessibilityRole).toBe('alert');
    expect(block.props.accessibilityLiveRegion).toBe('polite');

    const error = byTestId(renderer, 'session-changes-review-error');
    expect(error.props.accessibilityRole).toBe('alert');
    expect(error.props.accessibilityLiveRegion).toBe('polite');
    expect(error.props.children).toBe('Could not send the review.');
    expect(announceForA11y).not.toHaveBeenCalled();
    expect(byTestId(renderer, 'session-changes-review-send').props.disabled).toBe(true);
  });

  it('announces the block reason and send error imperatively on iOS', async () => {
    platform.os = 'ios';
    const renderer = await renderSheet({
      block: { kind: 'read-only' },
      error: 'Could not send the review.',
    });

    const block = byTestId(renderer, 'session-changes-review-block');
    expect(block.props.accessibilityRole).toBe('alert');
    expect(block.props.accessibilityLiveRegion).toBeUndefined();

    const error = byTestId(renderer, 'session-changes-review-error');
    expect(error.props.accessibilityRole).toBe('alert');
    expect(error.props.accessibilityLiveRegion).toBeUndefined();
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.sessionChanges.readOnlyReason');
    expect(announceForA11y).toHaveBeenCalledWith('Could not send the review.');
    expect(byTestId(renderer, 'session-changes-review-send').props.disabled).toBe(true);
  });
});
