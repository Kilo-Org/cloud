import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type SessionChangesDraft,
  type SessionChangesReviewVerificationState,
} from '@/lib/session-changes-review';
import { type WorktreeReviewComment } from '@kilocode/app-shared/worktree-review';

import { SessionChangesReviewSheet } from './session-changes-review-sheet';

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const CAPTURE = {
  userId: 'user-one',
  organizationId: undefined,
  workspaceScope: 'worktree:one',
  sourceCloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
  revision: 4,
  capturedAt: '2026-11-12T10:00:00.000Z',
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
};

function comment(
  id: string,
  { path, line, text }: { path: string; line: number; text: string }
): WorktreeReviewComment {
  return {
    id,
    anchor: {
      capture: CAPTURE,
      path,
      range: { side: 'additions', startLine: line, endLine: line },
      quote: {
        source: 'saved-patch',
        lines: [{ lineNumber: line, kind: 'addition', text: `${text}\n` }],
      },
    },
    text: `feedback ${id}`,
  };
}

const DRAFT: SessionChangesDraft = {
  comments: [
    comment('comment-one', { path: 'src/app.ts', line: 2, text: 'const retries = 3;' }),
    comment('comment-two', { path: 'src/client.ts', line: 14, text: 'await sendRequest();' }),
  ],
};

const VERIFIED: SessionChangesReviewVerificationState = {
  status: 'verified',
  unappliedCommentIds: new Set<string>(),
};

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderSheet(
  overrides: Partial<Parameters<typeof SessionChangesReviewSheet>[0]> = {}
): TestRenderer.ReactTestRenderer {
  act(() => {
    const element = createElement(SessionChangesReviewSheet, {
      visible: true,
      draft: DRAFT,
      staleCommentIds: new Set<string>(),
      verification: VERIFIED,
      block: undefined,
      error: undefined,
      sending: false,
      onClose: vi.fn<() => void>(),
      onSend: vi.fn<() => void>(),
      onDiscard: vi.fn<() => void>(),
      onRetryVerification: vi.fn<() => void>(),
      onRemoveComment: vi.fn<(id: string) => void>(),
      ...overrides,
    });
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('review sheet did not render');
  }
  return renderer;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('SessionChangesReviewSheet verification states', () => {
  it('sends a happy verified draft with no verification notices', () => {
    const sheet = renderSheet();
    const send = sheet.root.findByProps({ testID: 'session-changes-review-send' });

    expect(send.props.disabled).toBe(false);
    expect(sheet.root.findAllByProps({ testID: 'session-changes-review-verifying' })).toEqual([]);
    expect(sheet.root.findAllByProps({ testID: 'session-changes-review-unverified' })).toEqual([]);
    expect(
      sheet.root.findAllByProps({ testID: 'session-changes-review-unapplied-comment' })
    ).toEqual([]);
  });

  it('shows checking feedback and blocks send while verifying stale comments', () => {
    const sheet = renderSheet({
      staleCommentIds: new Set(['comment-one']),
      verification: { status: 'verifying', commentIds: ['comment-one'] },
    });

    expect(
      sheet.root.findByProps({ testID: 'session-changes-review-verifying' }).props.children
    ).toBe('agentChat.sessionChanges.verifying');
    expect(sheet.root.findByProps({ testID: 'session-changes-review-send' }).props.disabled).toBe(
      true
    );
  });

  it('flags an unapplied comment and blocks send until it is removed', () => {
    const onRemoveComment = vi.fn<(id: string) => void>();
    const sheet = renderSheet({
      staleCommentIds: new Set(['comment-two']),
      verification: {
        status: 'verified',
        unappliedCommentIds: new Set(['comment-two']),
      },
      onRemoveComment,
    });

    const flags = sheet.root.findAllByProps({
      testID: 'session-changes-review-unapplied-comment',
    });
    expect(flags).toHaveLength(1);
    expect(flags[0]?.props.children).toBe('agentChat.sessionChanges.unappliedComment');
    expect(sheet.root.findByProps({ testID: 'session-changes-review-send' }).props.disabled).toBe(
      true
    );

    act(() => {
      const remove = sheet.root.findAllByProps({
        testID: 'session-changes-review-remove-comment',
      })[1];
      (remove?.props.onPress as (() => void) | undefined)?.();
    });
    expect(onRemoveComment).toHaveBeenCalledWith('comment-two');
  });

  it('offers retry when verification could not complete', () => {
    const onRetryVerification = vi.fn<() => void>();
    const sheet = renderSheet({
      staleCommentIds: new Set(['comment-one']),
      verification: { status: 'unverified', unappliedCommentIds: new Set<string>() },
      onRetryVerification,
    });

    expect(
      sheet.root.findByProps({ testID: 'session-changes-review-unverified' }).props.children
    ).toBe('agentChat.sessionChanges.unverified');
    const retry = sheet.root.findByProps({ testID: 'session-changes-review-retry' });
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetryVerification).toHaveBeenCalledOnce();
    expect(sheet.root.findByProps({ testID: 'session-changes-review-send' }).props.disabled).toBe(
      true
    );
  });

  it('keeps an empty draft disabled and surfaces the supplied error', () => {
    const sheet = renderSheet({
      draft: { comments: [] },
      error: 'Could not send review.',
    });

    expect(sheet.root.findByProps({ testID: 'session-changes-review-send' }).props.disabled).toBe(
      true
    );
    expect(
      sheet.root.findAll(node => node.props.children === 'Could not send review.')
    ).toHaveLength(1);
  });
});
