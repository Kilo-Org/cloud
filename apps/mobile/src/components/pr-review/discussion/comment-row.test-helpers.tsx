import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { vi } from 'vitest';

import { CommentRow } from './comment-row';
import { CommentModerationProvider } from './comment-moderation';
import { type ReviewComment } from '@/lib/pr-review/discussion/review-discussion-types';

// ── Fixture ──────────────────────────────────────────────────────────

export function makeComment(overrides: Partial<ReviewComment> = {}): ReviewComment {
  const comment: ReviewComment = {
    commentId: 1,
    nodeId: 'C1',
    author: { login: 'alice', avatarUrl: 'https://example.com/a.png' },
    bodyMarkdown: 'hello',
    createdAt: '2024-01-01T00:00:00Z',
    reactions: [{ content: 'THUMBS_UP', count: 2, viewerHasReacted: false }],
    ...overrides,
  };
  return comment;
}

// ── Mocks ────────────────────────────────────────────────────────────
export type AlertButton = { text?: string; onPress?: () => void };
export type MutationOptions = {
  onSuccess?: (result: unknown, input?: unknown) => void;
  onError?: (error: unknown, variables?: unknown) => void;
};

const mockState = vi.hoisted(() => ({
  alertCalls: [] as { title: string; message: string; buttons: AlertButton[] }[],
  showActionSheetMock: vi.fn(),
  mutateFns: [] as ReturnType<typeof vi.fn>[],
  capturedOptions: [] as MutationOptions[],
  markdownRenders: { count: 0 },
}));
export const { alertCalls, showActionSheetMock, mutateFns, capturedOptions, markdownRenders } =
  mockState;

vi.mock('react-native', () => ({
  Alert: {
    alert: (title: string, message: string, buttons: AlertButton[]) => {
      mockState.alertCalls.push({ title, message, buttons });
    },
  },
  Pressable: 'Pressable',
  View: 'View',
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));

vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: mockState.showActionSheetMock }),
}));

vi.mock('@tanstack/react-query', () => ({
  useMutation: (options: MutationOptions) => {
    mockState.capturedOptions.push(options);
    const mutate = vi.fn();
    mockState.mutateFns.push(mutate);
    return { mutate, mutateAsync: vi.fn() };
  },
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@/components/agents/markdown-text', async () => {
  const { createElement: createHostElement } = await import('react');
  return {
    MarkdownText: function MarkdownText(props: Record<string, unknown>) {
      mockState.markdownRenders.count += 1;
      return createHostElement('MarkdownText', props);
    },
  };
});
vi.mock('@/components/ui/icons', () => ({ MoreHorizontal: 'MoreHorizontal' }));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/pr-review/discussion/pr-comment-fix-with-kilo', () => ({
  PrCommentFixWithKilo: 'PrCommentFixWithKilo',
}));
vi.mock('@/components/pr-review/discussion/reactions-row', () => ({
  ReactionsRow: 'ReactionsRow',
}));

const toastState = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
export const { toastSuccess, toastError } = toastState;

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: toastState.toastSuccess, error: toastState.toastError },
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000000' }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    moderation: {
      listHiddenUsers: { queryKey: () => ['moderation', 'listHiddenUsers'] },
      reportContent: { mutationOptions: (opts: MutationOptions) => opts },
      reportUser: { mutationOptions: (opts: MutationOptions) => opts },
      blockUser: { mutationOptions: (opts: MutationOptions) => opts },
      muteUser: { mutationOptions: (opts: MutationOptions) => opts },
    },
  }),
}));

vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
  parseTimestamp: () => new Date('2024-01-01T00:00:00Z'),
  timeAgo: () => '2d ago',
}));

// ── Helpers ──────────────────────────────────────────────────────────

export async function renderCommentRow(
  comment: ReviewComment,
  viewerLogin: string | null = 'bob',
  extra: {
    readOnly?: boolean;
    reactionsSupported?: boolean;
    onEditComment?: () => void;
    onDeleteComment?: () => void;
  } = {}
): Promise<TestRenderer.ReactTestRenderer> {
  let renderer: TestRenderer.ReactTestRenderer | null = null;
  await act(async () => {
    await Promise.resolve();
    renderer = TestRenderer.create(
      createElement(
        CommentModerationProvider,
        null,
        createElement(CommentRow, {
          comment,
          owner: 'octocat',
          repo: 'hello',
          number: 7,
          commentKind: 'review',
          onToggleReaction: vi.fn<() => void>(),
          viewerLogin,
          ...extra,
        })
      )
    );
  });
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}
