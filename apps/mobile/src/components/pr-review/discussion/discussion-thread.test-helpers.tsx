// Shared harness for discussion-thread.test.tsx,
// discussion-thread.provider-gate.test.tsx, and
// discussion-thread.touch-target.test.tsx: the module-mock harness, fixtures,
// hoisted mutation state, and render/query helpers. The vi.mock registrations
// in this module body run while it is evaluated — which is why each test file
// must import this module FIRST, before the discussion-thread modules that
// resolve against these mocks.

import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { vi } from 'vitest';

import {
  type ReviewComment,
  type ReviewThread,
} from '@/lib/pr-review/discussion/review-discussion-types';
import { type ProviderPrRef, ProviderPrScopeProvider } from '@/lib/pr-review/provider-pr-ref';

import { DiscussionMutationsProvider } from './discussion-mutations';

// ── Hoisted mutation state ───────────────────────────────────────────

const hoisted = vi.hoisted(() => ({
  resolveMutateAsync: vi.fn(() => Promise.resolve()),
  unresolveMutateAsync: vi.fn(() => Promise.resolve()),
  addReactionMutate: vi.fn(),
  removeReactionMutate: vi.fn(),
  replyMutate: vi.fn(),
  hookCounts: { addReaction: 0, removeReaction: 0, reply: 0, resolve: 0, unresolve: 0 },
  reactionState: {
    addPending: false,
    addCommentNodeId: null as string | null,
    removePending: false,
    removeCommentNodeId: null as string | null,
  },
  commentRowRenders: new Map<string, number>(),
}));

export const resolveMutateAsync = hoisted.resolveMutateAsync;
export const unresolveMutateAsync = hoisted.unresolveMutateAsync;
export const hookCounts = hoisted.hookCounts;
export const reactionState = hoisted.reactionState;
export const commentRowRenders = hoisted.commentRowRenders;

// ── Mocks ────────────────────────────────────────────────────────────

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));

vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
}));

vi.mock('@/components/ui/icons', () => ({
  Check: 'Check',
  CheckCheck: 'CheckCheck',
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
}));

vi.mock('@/components/pr-review/discussion/comment-row', async () => {
  const { createElement: createHostElement, memo } = await import('react');
  const CommentRow = memo(function MockCommentRow(props: { comment: { nodeId: string } }) {
    hoisted.commentRowRenders.set(
      props.comment.nodeId,
      (hoisted.commentRowRenders.get(props.comment.nodeId) ?? 0) + 1
    );
    return createHostElement('CommentRow', props);
  });
  return { CommentRow };
});

vi.mock('@/components/pr-review/discussion/reply-input', () => ({
  ReplyInput: 'ReplyInput',
}));

vi.mock('@/components/pr-review/discussion/thread-diff-snippet', () => ({
  ThreadDiffSnippet: 'ThreadDiffSnippet',
}));

vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#000000',
    mutedForeground: '#6F6A61',
    good: '#22C55E',
    destructive: '#EF4444',
    warn: '#F59E0B',
  }),
}));

vi.mock('@/lib/pr-review/discussion/use-review-discussion-mutations', () => ({
  useAddReactionMutation: () => {
    hoisted.hookCounts.addReaction += 1;
    return {
      mutate: hoisted.addReactionMutate,
      isPending: hoisted.reactionState.addPending,
      variables: hoisted.reactionState.addCommentNodeId
        ? { commentNodeId: hoisted.reactionState.addCommentNodeId, content: 'THUMBS_UP' }
        : undefined,
    };
  },
  useRemoveReactionMutation: () => {
    hoisted.hookCounts.removeReaction += 1;
    return {
      mutate: hoisted.removeReactionMutate,
      isPending: hoisted.reactionState.removePending,
      variables: hoisted.reactionState.removeCommentNodeId
        ? { commentNodeId: hoisted.reactionState.removeCommentNodeId, content: 'THUMBS_UP' }
        : undefined,
    };
  },
  useReplyToCommentMutation: () => {
    hoisted.hookCounts.reply += 1;
    return { mutate: hoisted.replyMutate, mutateAsync: vi.fn(), isPending: false };
  },
  useResolveThreadMutation: () => {
    hoisted.hookCounts.resolve += 1;
    return { mutateAsync: hoisted.resolveMutateAsync, isPending: false };
  },
  useUnresolveThreadMutation: () => {
    hoisted.hookCounts.unresolve += 1;
    return { mutateAsync: hoisted.unresolveMutateAsync, isPending: false };
  },
}));

// ── Fixtures ─────────────────────────────────────────────────────────

export function makeThread(overrides: Partial<ReviewThread> = {}): ReviewThread {
  return {
    threadId: 'T1',
    isResolved: false,
    isOutdated: false,
    subjectType: 'LINE',
    path: 'src/index.ts',
    line: 10,
    startLine: null,
    originalLine: null,
    originalStartLine: null,
    diffSide: 'RIGHT',
    diffHunk: null,
    comments: [
      {
        commentId: 1,
        nodeId: 'C1',
        author: { login: 'alice', avatarUrl: 'https://example.com/a.png' },
        bodyMarkdown: 'hello',
        createdAt: '2024-01-01T00:00:00Z',
        reactions: [{ content: 'THUMBS_UP', count: 2, viewerHasReacted: false }],
      },
    ],
    ...overrides,
  };
}

export function makeComment(nodeId: string, commentId: number): ReviewComment {
  return {
    commentId,
    nodeId,
    author: { login: 'alice', avatarUrl: null },
    bodyMarkdown: `body ${nodeId}`,
    createdAt: '2024-01-01T00:00:00Z',
    reactions: [{ content: 'THUMBS_UP', count: 2, viewerHasReacted: false }],
  };
}

export const baseProps = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  expanded: false,
  onToggleExpand: vi.fn<() => void>(),
};

// ── Reset ────────────────────────────────────────────────────────────

export function resetDiscussionThreadMocks(): void {
  vi.clearAllMocks();
  hoisted.hookCounts.addReaction = 0;
  hoisted.hookCounts.removeReaction = 0;
  hoisted.hookCounts.reply = 0;
  hoisted.hookCounts.resolve = 0;
  hoisted.hookCounts.unresolve = 0;
  hoisted.reactionState.addPending = false;
  hoisted.reactionState.addCommentNodeId = null;
  hoisted.reactionState.removePending = false;
  hoisted.reactionState.removeCommentNodeId = null;
  hoisted.commentRowRenders.clear();
}

// ── Render and query helpers ─────────────────────────────────────────

export async function render(
  element: ReactElement,
  ref?: ProviderPrRef | null
): Promise<TestRenderer.ReactTestRenderer> {
  const card = createElement(DiscussionMutationsProvider, null, element);
  const tree = ref ? (
    <ProviderPrScopeProvider value={{ ref, organizationId: null }}>{card}</ProviderPrScopeProvider>
  ) : (
    card
  );
  let renderer: TestRenderer.ReactTestRenderer | null = null;
  await act(async () => {
    await Promise.resolve();
    renderer = TestRenderer.create(tree);
  });
  // Runtime safety: act() could theoretically fail without assigning.
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}

export function findNode(
  root: TestRenderer.ReactTestInstance,
  type: string,
  match: (props: Record<string, unknown>) => boolean
): TestRenderer.ReactTestInstance | undefined {
  return root.find(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === type &&
      match(node.props as Record<string, unknown>)
  );
}

export function findPressableByA11yLabel(
  root: TestRenderer.ReactTestInstance,
  label: string
): TestRenderer.ReactTestInstance | undefined {
  return findNode(root, 'Pressable', p => p.accessibilityLabel === label);
}

export function findCommentRow(
  renderer: TestRenderer.ReactTestRenderer
): TestRenderer.ReactTestInstance {
  return renderer.root.find(
    node => typeof node.type === 'string' && (node.type as string) === 'CommentRow'
  );
}

export function countByType(
  root: TestRenderer.ReactTestInstance,
  type: string,
  match?: (props: Record<string, unknown>) => boolean
): number {
  return root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === type &&
      (match === undefined || match(node.props as Record<string, unknown>))
  ).length;
}

export function pressableCount(root: TestRenderer.ReactTestInstance, label: string): number {
  return countByType(
    root,
    'Pressable',
    props => props.accessibilityLabel === label || props.children === label
  );
}

/** Press the resolve toggle (its own nested pressable in the header). */
export function pressResolve(root: TestRenderer.ReactTestInstance): void {
  const resolveToggle = root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'Pressable' &&
      (node.props as Record<string, unknown>).accessibilityLabel === 'Resolve thread'
  )[0];
  if (!resolveToggle) {
    throw new Error('Resolve toggle not found');
  }
  act(() => {
    (resolveToggle.props as { onPress?: () => void }).onPress?.();
  });
}
