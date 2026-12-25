/* eslint-disable max-lines -- one suite for the thread card's collapsed/expanded states, its resolve action, its CTA scope and the own-comment row wiring */
import { createElement, Fragment } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscussionMutationsProvider } from './discussion-mutations';
import { DiscussionThread } from './discussion-thread';
import {
  type ReviewComment,
  type ReviewThread,
} from '@/lib/pr-review/discussion/review-discussion-types';
import { type ProviderPrRef, ProviderPrScopeProvider } from '@/lib/pr-review/provider-pr-ref';

// ── Fixture ──────────────────────────────────────────────────────────

function makeThread(overrides: Partial<ReviewThread> = {}): ReviewThread {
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

function makeComment(nodeId: string, commentId: number): ReviewComment {
  return {
    commentId,
    nodeId,
    author: { login: 'alice', avatarUrl: null },
    bodyMarkdown: `body ${nodeId}`,
    createdAt: '2024-01-01T00:00:00Z',
    reactions: [{ content: 'THUMBS_UP', count: 2, viewerHasReacted: false }],
  };
}

const baseProps = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  expanded: false,
  onToggleExpand: vi.fn<() => void>(),
};

// ── Mocks ────────────────────────────────────────────────────────────

const {
  resolveMutate,
  unresolveMutate,
  addReactionMutate,
  removeReactionMutate,
  replyMutate,
  hookCounts,
  reactionState,
  commentRowRenders,
} = vi.hoisted(() => ({
  resolveMutate: vi.fn(),
  unresolveMutate: vi.fn(),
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
    commentRowRenders.set(
      props.comment.nodeId,
      (commentRowRenders.get(props.comment.nodeId) ?? 0) + 1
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
    hookCounts.addReaction += 1;
    return {
      mutate: addReactionMutate,
      isPending: reactionState.addPending,
      variables: reactionState.addCommentNodeId
        ? { commentNodeId: reactionState.addCommentNodeId, content: 'THUMBS_UP' }
        : undefined,
    };
  },
  useRemoveReactionMutation: () => {
    hookCounts.removeReaction += 1;
    return {
      mutate: removeReactionMutate,
      isPending: reactionState.removePending,
      variables: reactionState.removeCommentNodeId
        ? { commentNodeId: reactionState.removeCommentNodeId, content: 'THUMBS_UP' }
        : undefined,
    };
  },
  useReplyToCommentMutation: () => {
    hookCounts.reply += 1;
    return { mutate: replyMutate, mutateAsync: vi.fn(), isPending: false };
  },
  useResolveThreadMutation: () => {
    hookCounts.resolve += 1;
    return { mutate: resolveMutate, isPending: false };
  },
  useUnresolveThreadMutation: () => {
    hookCounts.unresolve += 1;
    return { mutate: unresolveMutate, isPending: false };
  },
}));

// ── Helpers ──────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  hookCounts.addReaction = 0;
  hookCounts.removeReaction = 0;
  hookCounts.reply = 0;
  hookCounts.resolve = 0;
  hookCounts.unresolve = 0;
  reactionState.addPending = false;
  reactionState.addCommentNodeId = null;
  reactionState.removePending = false;
  reactionState.removeCommentNodeId = null;
  commentRowRenders.clear();
});

async function render(element: React.ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  let renderer: TestRenderer.ReactTestRenderer | null = null;
  await act(async () => {
    await Promise.resolve();
    renderer = TestRenderer.create(createElement(DiscussionMutationsProvider, null, element));
  });
  // Runtime safety: act() could theoretically fail without assigning.
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}

function findNode(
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

function findPressableByA11yLabel(
  root: TestRenderer.ReactTestInstance,
  label: string
): TestRenderer.ReactTestInstance | undefined {
  return findNode(root, 'Pressable', p => p.accessibilityLabel === label);
}

function findCommentRow(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
  return renderer.root.find(
    node => typeof node.type === 'string' && (node.type as string) === 'CommentRow'
  );
}

// ── Tests ────────────────────────────────────────────────────────────

describe('DiscussionThread collapsed card', () => {
  it('has a pressable root with button role and collapsed state', async () => {
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: false })
    );
    const node = findPressableByA11yLabel(
      renderer.root,
      'Discussion thread src/index.ts L10 (Right side)'
    );
    if (!node) {
      throw new Error('Collapsed thread root not found');
    }

    expect(typeof node.type).toBe('string');
    expect(node.type).toBe('Pressable');
    expect(node.props.accessibilityRole).toBe('button');
    expect(node.props.accessibilityState).toEqual({ expanded: false });
    expect(node.props.accessibilityLabel).toBe('Discussion thread src/index.ts L10 (Right side)');
    expect(node.props.className).toContain('active:opacity-70');

    renderer.unmount();
  });

  it('fires onToggleExpand when the root is pressed', async () => {
    const onToggleExpand = vi.fn<() => void>();
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, {
        ...baseProps,
        thread,
        expanded: false,
        onToggleExpand,
      })
    );
    const rootNode = findPressableByA11yLabel(
      renderer.root,
      'Discussion thread src/index.ts L10 (Right side)'
    );
    if (!rootNode) {
      throw new Error('Collapsed thread root not found');
    }

    (rootNode.props.onPress as () => void)();
    expect(onToggleExpand).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('has no pressable header label row inside the collapsed root', async () => {
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: false })
    );
    // The inner label row is a View, not a Pressable.
    const expandPressables = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Pressable' &&
        ((node.props as Record<string, unknown>).accessibilityLabel === 'Expand thread' ||
          (node.props as Record<string, unknown>).accessibilityLabel === 'Collapse thread')
    );
    expect(expandPressables).toHaveLength(0);

    renderer.unmount();
  });

  it('contains a resolve toggle pressable', async () => {
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: false })
    );

    const resolveButton = findPressableByA11yLabel(renderer.root, 'Resolve thread');
    expect(resolveButton).toBeDefined();

    renderer.unmount();
  });
});

describe('DiscussionThread expanded card', () => {
  it('roots the expanded card in the shared surface with the thread a11y label', async () => {
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: true })
    );
    const card = renderer.root.find(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'View' &&
        (node.props as Record<string, unknown>).accessibilityLabel ===
          'Discussion thread src/index.ts L10 (Right side)'
    );

    expect(card.props.accessibilityLabel).toBe('Discussion thread src/index.ts L10 (Right side)');

    renderer.unmount();
  });

  it('has a pressable header label row for collapsing', async () => {
    const onToggleExpand = vi.fn<() => void>();
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, {
        ...baseProps,
        thread,
        expanded: true,
        onToggleExpand,
      })
    );

    const collapseButton = findPressableByA11yLabel(renderer.root, 'Collapse thread');
    if (!collapseButton) {
      throw new Error('Collapse thread button not found');
    }

    (collapseButton.props.onPress as () => void)();
    expect(onToggleExpand).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('renders comments and reply input when expanded', async () => {
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: true })
    );

    expect(
      renderer.root.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'CommentRow'
      )
    ).toHaveLength(1);
    expect(
      renderer.root.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'ReplyInput'
      )
    ).toHaveLength(1);

    renderer.unmount();
  });
});

describe('DiscussionThread comment row CTA scope (s2)', () => {
  it('passes the provider triple and the review kind to each comment row', async () => {
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: true })
    );

    const row = renderer.root.find(
      node => typeof node.type === 'string' && (node.type as string) === 'CommentRow'
    );
    expect(row.props).toMatchObject({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      commentKind: 'review',
      comment: { commentId: 1 },
    });

    renderer.unmount();
  });
});

// s4: the tab owns the own-comment writes; the thread card binds each comment
// with `kind: 'review'` and forwards it to the callback.
describe('DiscussionThread own-comment action binding (s4)', () => {
  it('binds each comment with kind review and hands it to the callback', async () => {
    const onEditComment = vi.fn<(comment: unknown, kind: unknown) => void>();
    const onDeleteComment = vi.fn<(comment: unknown, kind: unknown) => void>();
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, {
        ...baseProps,
        thread,
        expanded: true,
        onEditComment,
        onDeleteComment,
      })
    );

    const row = findCommentRow(renderer);
    (row.props.onEditComment as () => void)();
    (row.props.onDeleteComment as () => void)();
    expect(onEditComment).toHaveBeenCalledWith(thread.comments[0], 'review');
    expect(onDeleteComment).toHaveBeenCalledWith(thread.comments[0], 'review');

    renderer.unmount();
  });

  it('leaves the row without own-comment callbacks when none are passed (provider scope)', async () => {
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: true })
    );

    const row = findCommentRow(renderer);
    expect(row.props.onEditComment).toBeUndefined();
    expect(row.props.onDeleteComment).toBeUndefined();

    renderer.unmount();
  });
});

describe('DiscussionThread anchor label', () => {
  it('renders anchor Text single-line with flex-1 class', async () => {
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: false })
    );

    const anchorText = findNode(
      renderer.root,
      'Text',
      p => p.children === 'src/index.ts L10 (Right side)'
    );
    expect(anchorText).toBeDefined();
    if (!anchorText) {
      throw new Error('Anchor label Text not found');
    }

    expect(anchorText.props.numberOfLines).toBe(1);
    expect(anchorText.props.className).toContain('flex-1');

    renderer.unmount();
  });
});

describe('DiscussionThread resolve action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls resolveMutate with threadId and never fires expand', async () => {
    const onToggleExpand = vi.fn<() => void>();
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, {
        ...baseProps,
        thread,
        expanded: false,
        onToggleExpand,
      })
    );

    const resolveButton = findPressableByA11yLabel(renderer.root, 'Resolve thread');
    if (!resolveButton) {
      throw new Error('Resolve thread button not found');
    }
    act(() => {
      (resolveButton.props.onPress as () => void)();
    });

    expect(resolveMutate).toHaveBeenCalledTimes(1);
    expect(resolveMutate).toHaveBeenCalledWith({ threadId: 'T1' });
    expect(unresolveMutate).not.toHaveBeenCalled();
    expect(onToggleExpand).not.toHaveBeenCalled();

    renderer.unmount();
  });
});

describe('DiscussionThread shared mutations (perf)', () => {
  it('creates shared resolve/unresolve/reply mutations once per provider and reaction hooks only for expanded GitHub threads', async () => {
    const renderer = await render(
      createElement(
        Fragment,
        null,
        createElement(DiscussionThread, {
          ...baseProps,
          thread: makeThread({ threadId: 'T1' }),
          expanded: false,
        }),
        createElement(DiscussionThread, {
          ...baseProps,
          thread: makeThread({ threadId: 'T2' }),
          expanded: false,
        }),
        createElement(DiscussionThread, {
          ...baseProps,
          thread: makeThread({ threadId: 'T3' }),
          expanded: true,
        })
      )
    );

    expect(hookCounts.resolve).toBe(1);
    expect(hookCounts.unresolve).toBe(1);
    expect(hookCounts.reply).toBe(1);
    expect(hookCounts.addReaction).toBe(1);
    expect(hookCounts.removeReaction).toBe(1);

    renderer.unmount();
  });

  it('mounts zero reaction hooks on an expanded non-GitHub thread', async () => {
    const bitbucketRef: ProviderPrRef = {
      platform: 'bitbucket',
      workspace: 'acme',
      repoSlug: 'api',
      prId: 42,
    };
    const renderer = await render(
      <ProviderPrScopeProvider value={{ ref: bitbucketRef, organizationId: null }}>
        <DiscussionThread {...baseProps} thread={makeThread()} expanded />
      </ProviderPrScopeProvider>
    );

    expect(hookCounts.addReaction).toBe(0);
    expect(hookCounts.removeReaction).toBe(0);
    expect(hookCounts.resolve).toBe(1);
    expect(hookCounts.unresolve).toBe(1);
    expect(hookCounts.reply).toBe(1);

    renderer.unmount();
  });
});

describe('DiscussionThread comment row re-render scoping (perf)', () => {
  it('keeps comment rows from re-rendering when the thread re-renders with unchanged state', async () => {
    const thread = makeThread({ comments: [makeComment('C1', 1), makeComment('C2', 2)] });
    const props = {
      ...baseProps,
      thread,
      expanded: true,
      onEditComment: vi.fn<(comment: ReviewComment, kind: unknown) => void>(),
      onDeleteComment: vi.fn<(comment: ReviewComment, kind: unknown) => void>(),
    };
    const renderer = await render(createElement(DiscussionThread, props));
    expect(commentRowRenders.get('C1')).toBe(1);
    expect(commentRowRenders.get('C2')).toBe(1);

    act(() => {
      renderer.update(
        createElement(DiscussionMutationsProvider, null, createElement(DiscussionThread, props))
      );
    });

    expect(commentRowRenders.get('C1')).toBe(1);
    expect(commentRowRenders.get('C2')).toBe(1);

    renderer.unmount();
  });

  it('passes reactionsDisabled only to the pending comment row', async () => {
    const thread = makeThread({ comments: [makeComment('C1', 1), makeComment('C2', 2)] });
    const props = { ...baseProps, thread, expanded: true };
    const renderer = await render(createElement(DiscussionThread, props));
    expect(commentRowRenders.get('C1')).toBe(1);
    expect(commentRowRenders.get('C2')).toBe(1);

    reactionState.addPending = true;
    reactionState.addCommentNodeId = 'C1';
    act(() => {
      renderer.update(
        createElement(DiscussionMutationsProvider, null, createElement(DiscussionThread, props))
      );
    });

    const rows = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'CommentRow'
    );
    const rowC1 = rows.find(
      node => (node.props.comment as ReviewComment | undefined)?.nodeId === 'C1'
    );
    const rowC2 = rows.find(
      node => (node.props.comment as ReviewComment | undefined)?.nodeId === 'C2'
    );
    expect(rowC1?.props.reactionsDisabled).toBe(true);
    expect(rowC2?.props.reactionsDisabled).toBe(false);
    expect(commentRowRenders.get('C1')).toBe(2);
    expect(commentRowRenders.get('C2')).toBe(1);

    renderer.unmount();
  });
});
