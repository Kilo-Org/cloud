/* eslint-disable max-lines -- one suite for the thread card's collapsed/expanded states, its resolve action, its CTA scope and the own-comment row wiring */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscussionThread } from './discussion-thread';
import {
  type DiscussionMutations,
  DiscussionMutationsProvider,
  useDiscussionMutations,
} from './discussion-mutations';
import {
  type ReviewComment,
  type ReviewThread,
} from '@/lib/pr-review/discussion/review-discussion-types';
import { type ProviderPrRef, ProviderPrScopeProvider } from '@/lib/pr-review/provider-pr-ref';

// ── Fixture ──────────────────────────────────────────────────────────

function makeComment(overrides: Partial<ReviewComment> = {}): ReviewComment {
  return {
    commentId: 1,
    nodeId: 'C1',
    author: { login: 'alice', avatarUrl: 'https://example.com/a.png' },
    bodyMarkdown: 'hello',
    createdAt: '2024-01-01T00:00:00Z',
    reactions: [{ content: 'THUMBS_UP', count: 2, viewerHasReacted: false }],
    ...overrides,
  };
}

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
    comments: [makeComment()],
    ...overrides,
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

const mutationHarness = vi.hoisted(() => ({
  resolveMutate: vi.fn(),
  unresolveMutate: vi.fn(),
  addReactionMutate: vi.fn(),
  removeReactionMutate: vi.fn(),
  replyMutateAsync: vi.fn(),
  calls: { resolve: 0, unresolve: 0, reply: 0, addReaction: 0, removeReaction: 0 },
  resolveState: {
    pendingThreadIds: [] as string[],
    pendingWithoutThreadId: false,
  },
  unresolveState: {
    pendingThreadIds: [] as string[],
    pendingWithoutThreadId: false,
  },
  addReactionState: {
    pendingCommentNodeIds: [] as string[],
    pendingWithoutCommentNodeId: false,
  },
  removeReactionState: {
    pendingCommentNodeIds: [] as string[],
    pendingWithoutCommentNodeId: false,
  },
}));

const { resolveMutate, unresolveMutate } = mutationHarness;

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

vi.mock('@/components/pr-review/discussion/comment-row', () => ({
  CommentRow: 'CommentRow',
}));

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
    mutationHarness.calls.addReaction += 1;
    return {
      mutate: mutationHarness.addReactionMutate,
      pendingCommentNodeIds: mutationHarness.addReactionState.pendingCommentNodeIds,
      pendingWithoutCommentNodeId: mutationHarness.addReactionState.pendingWithoutCommentNodeId,
    };
  },
  useRemoveReactionMutation: () => {
    mutationHarness.calls.removeReaction += 1;
    return {
      mutate: mutationHarness.removeReactionMutate,
      pendingCommentNodeIds: mutationHarness.removeReactionState.pendingCommentNodeIds,
      pendingWithoutCommentNodeId: mutationHarness.removeReactionState.pendingWithoutCommentNodeId,
    };
  },
  useReplyToCommentMutation: () => {
    mutationHarness.calls.reply += 1;
    return {
      mutate: vi.fn(),
      mutateAsync: mutationHarness.replyMutateAsync,
      isPending: false,
    };
  },
  useResolveThreadMutation: () => {
    mutationHarness.calls.resolve += 1;
    return {
      mutate: mutationHarness.resolveMutate,
      pendingThreadIds: mutationHarness.resolveState.pendingThreadIds,
      pendingWithoutThreadId: mutationHarness.resolveState.pendingWithoutThreadId,
    };
  },
  useUnresolveThreadMutation: () => {
    mutationHarness.calls.unresolve += 1;
    return {
      mutate: mutationHarness.unresolveMutate,
      pendingThreadIds: mutationHarness.unresolveState.pendingThreadIds,
      pendingWithoutThreadId: mutationHarness.unresolveState.pendingWithoutThreadId,
    };
  },
}));

// ── Helpers ──────────────────────────────────────────────────────────

async function render(element: React.ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  let renderer: TestRenderer.ReactTestRenderer | null = null;
  await act(async () => {
    await Promise.resolve();
    renderer = TestRenderer.create(element);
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
    const node = renderer.root.find(
      candidate =>
        typeof candidate.type === 'string' &&
        (candidate.type as string) === 'Pressable' &&
        candidate.props.accessibilityLabel === 'Discussion thread src/index.ts L10 (Right side)'
    );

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
    const rootNode = renderer.root.find(
      candidate =>
        typeof candidate.type === 'string' &&
        (candidate.type as string) === 'Pressable' &&
        candidate.props.accessibilityLabel === 'Discussion thread src/index.ts L10 (Right side)'
    );

    (rootNode.props.onPress as () => void)();
    expect(onToggleExpand).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('has no pressable header label row inside the collapsed root', async () => {
    const thread = makeThread();
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: false })
    );
    const rootNode = renderer.root.children[0] as TestRenderer.ReactTestInstance;

    // The inner label row is a View, not a Pressable.
    const expandPressables = rootNode.findAll(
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
      candidate =>
        typeof candidate.type === 'string' &&
        (candidate.type as string) === 'View' &&
        candidate.props.accessibilityLabel === 'Discussion thread src/index.ts L10 (Right side)'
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
    (resolveButton.props.onPress as () => void)();

    expect(resolveMutate).toHaveBeenCalledTimes(1);
    expect(resolveMutate).toHaveBeenCalledWith({ threadId: 'T1' });
    expect(unresolveMutate).not.toHaveBeenCalled();
    expect(onToggleExpand).not.toHaveBeenCalled();

    renderer.unmount();
  });
});

// Regression coverage for the shared discussion mutation provider, reaction
// hook scoping, row-scoped pending state and memoized comment rows.
describe('DiscussionThread shared mutations and row memoization', () => {
  const GITLAB_REF: ProviderPrRef = {
    platform: 'gitlab',
    projectPath: 'group/sub/repo',
    mrIid: 12,
  };

  function resetMutationHarness(): void {
    mutationHarness.calls.resolve = 0;
    mutationHarness.calls.unresolve = 0;
    mutationHarness.calls.reply = 0;
    mutationHarness.calls.addReaction = 0;
    mutationHarness.calls.removeReaction = 0;
    mutationHarness.resolveState.pendingThreadIds = [];
    mutationHarness.resolveState.pendingWithoutThreadId = false;
    mutationHarness.unresolveState.pendingThreadIds = [];
    mutationHarness.unresolveState.pendingWithoutThreadId = false;
    mutationHarness.addReactionState.pendingCommentNodeIds = [];
    mutationHarness.addReactionState.pendingWithoutCommentNodeId = false;
    mutationHarness.removeReactionState.pendingCommentNodeIds = [];
    mutationHarness.removeReactionState.pendingWithoutCommentNodeId = false;
  }

  beforeEach(() => {
    resetMutationHarness();
  });

  it('mounts resolve/unresolve/reply once for N threads inside DiscussionMutationsProvider and no reaction hooks while collapsed', async () => {
    const threads = [
      makeThread({ threadId: 'T1' }),
      makeThread({ threadId: 'T2' }),
      makeThread({ threadId: 'T3' }),
    ];
    const renderer = await render(
      createElement(
        DiscussionMutationsProvider,
        null,
        ...threads.map(thread =>
          createElement(DiscussionThread, { ...baseProps, thread, expanded: false })
        )
      )
    );

    expect(mutationHarness.calls.resolve).toBe(1);
    expect(mutationHarness.calls.unresolve).toBe(1);
    expect(mutationHarness.calls.reply).toBe(1);
    expect(mutationHarness.calls.addReaction).toBe(0);
    expect(mutationHarness.calls.removeReaction).toBe(0);

    renderer.unmount();
  });

  it('mounts reaction hooks only for an expanded GitHub thread', async () => {
    const githubRenderer = await render(
      createElement(DiscussionThread, {
        ...baseProps,
        thread: makeThread({ threadId: 'T1' }),
        expanded: true,
      })
    );
    expect(mutationHarness.calls.addReaction).toBe(1);
    expect(mutationHarness.calls.removeReaction).toBe(1);
    githubRenderer.unmount();

    resetMutationHarness();
    const collapsedRenderer = await render(
      createElement(DiscussionThread, {
        ...baseProps,
        thread: makeThread({ threadId: 'T2' }),
        expanded: false,
      })
    );
    expect(mutationHarness.calls.addReaction).toBe(0);
    expect(mutationHarness.calls.removeReaction).toBe(0);
    collapsedRenderer.unmount();

    resetMutationHarness();
    const gitlabRenderer = await render(
      <ProviderPrScopeProvider value={{ ref: GITLAB_REF, organizationId: null }}>
        <DiscussionThread {...baseProps} thread={makeThread({ threadId: 'D-12' })} expanded />
      </ProviderPrScopeProvider>
    );
    expect(mutationHarness.calls.addReaction).toBe(0);
    expect(mutationHarness.calls.removeReaction).toBe(0);
    gitlabRenderer.unmount();
  });

  it('scopes pending resolve state to the matching threadId', async () => {
    mutationHarness.resolveState.pendingThreadIds = ['T1'];
    const renderer = await render(
      createElement(
        DiscussionMutationsProvider,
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
        })
      )
    );
    const toggles = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Pressable' &&
        (node.props as Record<string, unknown>).accessibilityLabel === 'Resolve thread'
    );
    expect(toggles).toHaveLength(2);
    const [firstToggle, secondToggle] = toggles;
    if (!firstToggle || !secondToggle) {
      throw new Error('Expected two resolve toggles');
    }
    expect((firstToggle.props as Record<string, unknown>).disabled).toBe(true);
    expect((secondToggle.props as Record<string, unknown>).disabled).toBe(false);
    renderer.unmount();

    // A pending mutation without a threadId falls back to disabling the
    // thread(s) rather than silently leaving every toggle enabled.
    resetMutationHarness();
    mutationHarness.resolveState.pendingWithoutThreadId = true;
    const fallbackRenderer = await render(
      createElement(DiscussionThread, {
        ...baseProps,
        thread: makeThread({ threadId: 'T1' }),
        expanded: false,
      })
    );
    const fallbackToggle = findPressableByA11yLabel(fallbackRenderer.root, 'Resolve thread');
    expect(fallbackToggle).toBeDefined();
    if (!fallbackToggle) {
      throw new Error('Expected a fallback resolve toggle');
    }
    expect((fallbackToggle.props as Record<string, unknown>).disabled).toBe(true);
    fallbackRenderer.unmount();
  });

  it('disables both targets when resolve and unresolve are pending concurrently', async () => {
    mutationHarness.resolveState.pendingThreadIds = ['T1'];
    mutationHarness.unresolveState.pendingThreadIds = ['T2'];
    const renderer = await render(
      createElement(
        DiscussionMutationsProvider,
        null,
        createElement(DiscussionThread, {
          ...baseProps,
          thread: makeThread({ threadId: 'T1', isResolved: false }),
          expanded: false,
        }),
        createElement(DiscussionThread, {
          ...baseProps,
          thread: makeThread({ threadId: 'T2', isResolved: true }),
          expanded: false,
        }),
        createElement(DiscussionThread, {
          ...baseProps,
          thread: makeThread({ threadId: 'T3', isResolved: false }),
          expanded: false,
        })
      )
    );
    const resolveToggles = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Pressable' &&
        (node.props as Record<string, unknown>).accessibilityLabel === 'Resolve thread'
    );
    expect(resolveToggles).toHaveLength(2);
    const [firstResolveToggle, secondResolveToggle] = resolveToggles;
    if (!firstResolveToggle || !secondResolveToggle) {
      throw new Error('Expected two resolve toggles');
    }
    expect((firstResolveToggle.props as Record<string, unknown>).disabled).toBe(true);
    expect((secondResolveToggle.props as Record<string, unknown>).disabled).toBe(false);
    const unresolveToggle = findPressableByA11yLabel(renderer.root, 'Unresolve thread');
    expect(unresolveToggle).toBeDefined();
    if (!unresolveToggle) {
      throw new Error('Expected an unresolve toggle');
    }
    expect((unresolveToggle.props as Record<string, unknown>).disabled).toBe(true);
    renderer.unmount();

    // A pending unresolve without a threadId must still fall back to disabling
    // its target while a scoped resolve is pending.
    resetMutationHarness();
    mutationHarness.resolveState.pendingThreadIds = ['T1'];
    mutationHarness.unresolveState.pendingWithoutThreadId = true;
    const fallbackRenderer = await render(
      createElement(
        DiscussionMutationsProvider,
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
        })
      )
    );
    const fallbackToggles = fallbackRenderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Pressable' &&
        (node.props as Record<string, unknown>).accessibilityLabel === 'Resolve thread'
    );
    expect(fallbackToggles).toHaveLength(2);
    const [firstFallbackToggle, secondFallbackToggle] = fallbackToggles;
    if (!firstFallbackToggle || !secondFallbackToggle) {
      throw new Error('Expected two fallback resolve toggles');
    }
    expect((firstFallbackToggle.props as Record<string, unknown>).disabled).toBe(true);
    expect((secondFallbackToggle.props as Record<string, unknown>).disabled).toBe(true);
    fallbackRenderer.unmount();
  });

  it('keeps every thread with an in-flight resolve disabled when resolves overlap', async () => {
    mutationHarness.resolveState.pendingThreadIds = ['T1', 'T2'];
    const renderer = await render(
      createElement(
        DiscussionMutationsProvider,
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
          expanded: false,
        })
      )
    );
    const toggles = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Pressable' &&
        (node.props as Record<string, unknown>).accessibilityLabel === 'Resolve thread'
    );
    expect(toggles).toHaveLength(3);
    expect(toggles[0]?.props.disabled).toBe(true);
    expect(toggles[1]?.props.disabled).toBe(true);
    expect(toggles[2]?.props.disabled).toBe(false);
    renderer.unmount();
  });

  it('scopes reactionsDisabled to the comment rows with pending reactions', async () => {
    const thread = makeThread({
      comments: [
        makeComment(),
        makeComment({
          commentId: 2,
          nodeId: 'C2',
          author: { login: 'bob', avatarUrl: null },
          bodyMarkdown: 'second',
          createdAt: '2024-01-02T00:00:00Z',
          reactions: [],
        }),
        makeComment({
          commentId: 3,
          nodeId: 'C3',
          author: { login: 'carol', avatarUrl: null },
          bodyMarkdown: 'third',
          createdAt: '2024-01-03T00:00:00Z',
          reactions: [],
        }),
      ],
    });
    mutationHarness.addReactionState.pendingCommentNodeIds = ['C1'];
    mutationHarness.removeReactionState.pendingCommentNodeIds = ['C2'];
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: true })
    );

    const rows = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'CommentRow'
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]?.props.reactionsDisabled).toBe(true);
    expect(rows[1]?.props.reactionsDisabled).toBe(true);
    expect(rows[2]?.props.reactionsDisabled).toBe(false);
    renderer.unmount();

    // A pending removeReaction without a commentNodeId disables every row even
    // while a scoped addReaction is also in flight.
    resetMutationHarness();
    mutationHarness.addReactionState.pendingCommentNodeIds = ['C1'];
    mutationHarness.removeReactionState.pendingWithoutCommentNodeId = true;
    const fallbackRenderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: true })
    );
    const fallbackRows = fallbackRenderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'CommentRow'
    );
    expect(fallbackRows).toHaveLength(3);
    expect(fallbackRows[0]?.props.reactionsDisabled).toBe(true);
    expect(fallbackRows[1]?.props.reactionsDisabled).toBe(true);
    expect(fallbackRows[2]?.props.reactionsDisabled).toBe(true);
    fallbackRenderer.unmount();
  });

  it('disables every comment with an in-flight same-kind reaction', async () => {
    const thread = makeThread({
      comments: [
        makeComment(),
        makeComment({
          commentId: 2,
          nodeId: 'C2',
          author: { login: 'bob', avatarUrl: null },
          bodyMarkdown: 'second',
          createdAt: '2024-01-02T00:00:00Z',
          reactions: [],
        }),
        makeComment({
          commentId: 3,
          nodeId: 'C3',
          author: { login: 'carol', avatarUrl: null },
          bodyMarkdown: 'third',
          createdAt: '2024-01-03T00:00:00Z',
          reactions: [],
        }),
      ],
    });
    mutationHarness.addReactionState.pendingCommentNodeIds = ['C1', 'C2'];
    mutationHarness.removeReactionState.pendingCommentNodeIds = ['C3'];
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread, expanded: true })
    );
    const rows = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'CommentRow'
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]?.props.reactionsDisabled).toBe(true);
    expect(rows[1]?.props.reactionsDisabled).toBe(true);
    expect(rows[2]?.props.reactionsDisabled).toBe(true);
    renderer.unmount();
  });

  it('keeps the shared mutations value stable when hook result objects change', async () => {
    const captured: DiscussionMutations[] = [];
    function Consumer() {
      captured.push(useDiscussionMutations());
      return null;
    }
    const element = () =>
      createElement(DiscussionMutationsProvider, null, createElement(Consumer, null));
    const renderer = await render(element());
    await act(() => {
      renderer.update(element());
    });
    expect(captured.length).toBeGreaterThanOrEqual(2);
    expect(captured.every(value => value === captured[0])).toBe(true);
    renderer.unmount();
  });

  it('keeps per-row callbacks stable across parent re-renders so untouched CommentRows skip re-render', async () => {
    const onEditComment = vi.fn<(comment: unknown, kind: unknown) => void>();
    const onDeleteComment = vi.fn<(comment: unknown, kind: unknown) => void>();
    const thread = makeThread({
      comments: [
        makeComment(),
        makeComment({
          commentId: 2,
          nodeId: 'C2',
          author: { login: 'bob', avatarUrl: null },
          bodyMarkdown: 'second',
          createdAt: '2024-01-02T00:00:00Z',
          reactions: [],
        }),
      ],
    });
    const element = (onToggleExpand: () => void) =>
      createElement(DiscussionThread, {
        ...baseProps,
        thread,
        expanded: true,
        onToggleExpand,
        onEditComment,
        onDeleteComment,
      });
    const renderer = await render(element(vi.fn<() => void>()));
    const rows = () =>
      renderer.root.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'CommentRow'
      );
    const before = rows();
    const firstCallbacks = {
      onEdit: before[0]?.props.onEditComment,
      onDelete: before[0]?.props.onDeleteComment,
      onToggle: before[0]?.props.onToggleReaction,
    };
    const secondCallbacks = {
      onEdit: before[1]?.props.onEditComment,
      onDelete: before[1]?.props.onDeleteComment,
      onToggle: before[1]?.props.onToggleReaction,
    };

    await act(() => {
      renderer.update(element(vi.fn<() => void>()));
    });
    const after = rows();
    expect(after[0]?.props.onEditComment).toBe(firstCallbacks.onEdit);
    expect(after[0]?.props.onDeleteComment).toBe(firstCallbacks.onDelete);
    expect(after[0]?.props.onToggleReaction).toBe(firstCallbacks.onToggle);
    expect(after[1]?.props.onEditComment).toBe(secondCallbacks.onEdit);
    expect(after[1]?.props.onDeleteComment).toBe(secondCallbacks.onDelete);
    expect(after[1]?.props.onToggleReaction).toBe(secondCallbacks.onToggle);

    renderer.unmount();
  });
});
