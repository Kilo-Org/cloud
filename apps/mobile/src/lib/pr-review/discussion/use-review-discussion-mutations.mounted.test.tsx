// Mounted regression coverage for the cache-derived pending state on the shared
// discussion mutation hooks: concurrent writes must all stay pending, and a
// reaction's pending state must survive its collapsed thread unmounting and
// re-expanding while the request is still in flight.

import { QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, it, vi } from 'vitest';

import { createTestQueryClient, waitFor } from '@/test/render-with-providers';
import {
  useAddReactionMutation,
  useResolveThreadMutation,
} from '@/lib/pr-review/discussion/use-review-discussion-mutations';

const trpcMock = vi.hoisted(() => ({
  addReaction: vi.fn<(variables: unknown) => Promise<unknown>>(),
  removeReaction: vi.fn<(variables: unknown) => Promise<unknown>>(),
  resolveThread: vi.fn<(variables: unknown) => Promise<unknown>>(),
  unresolveThread: vi.fn<(variables: unknown) => Promise<unknown>>(),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubPrReview: {
      listReviewThreads: { pathFilter: () => ['githubPrReview', 'listReviewThreads'] },
      addReaction: {
        mutationOptions: (options: Record<string, unknown>) => ({
          ...options,
          mutationFn: (variables: unknown) => trpcMock.addReaction(variables),
        }),
      },
      removeReaction: {
        mutationOptions: (options: Record<string, unknown>) => ({
          ...options,
          mutationFn: (variables: unknown) => trpcMock.removeReaction(variables),
        }),
      },
    },
    providerReview: {
      listDiscussions: { pathFilter: () => ['providerReview', 'listDiscussions'] },
    },
  }),
  trpcClient: {
    githubPrReview: {
      resolveThread: { mutate: (variables: unknown) => trpcMock.resolveThread(variables) },
      unresolveThread: { mutate: (variables: unknown) => trpcMock.unresolveThread(variables) },
    },
  },
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'op-key' }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: vi.fn() }));

type AddReactionHolder = {
  pendingCommentNodeIds: readonly string[];
  pendingWithoutCommentNodeId: boolean;
  mutate: ((variables: { commentNodeId: string; content: 'THUMBS_UP' }) => void) | null;
};

function AddReactionProbe({
  threadId,
  holder,
}: {
  readonly threadId: string;
  readonly holder: AddReactionHolder;
}) {
  const addReaction = useAddReactionMutation(threadId);
  holder.pendingCommentNodeIds = addReaction.pendingCommentNodeIds;
  holder.pendingWithoutCommentNodeId = addReaction.pendingWithoutCommentNodeId;
  holder.mutate = addReaction.mutate;
  return null;
}

type ResolveHolder = {
  pendingThreadIds: readonly string[];
  pendingWithoutThreadId: boolean;
  mutate: ((variables: { threadId: string }) => void) | null;
};

function ResolveProbe({ holder }: { readonly holder: ResolveHolder }) {
  const resolve = useResolveThreadMutation();
  holder.pendingThreadIds = resolve.pendingThreadIds;
  holder.pendingWithoutThreadId = resolve.pendingWithoutThreadId;
  holder.mutate = resolve.mutate;
  return null;
}

async function renderTree(
  queryClient: ReturnType<typeof createTestQueryClient>,
  child: ReturnType<typeof createElement> | null
): Promise<TestRenderer.ReactTestRenderer> {
  let renderer: TestRenderer.ReactTestRenderer | null = null;
  await act(async () => {
    await Promise.resolve();
    renderer = TestRenderer.create(
      createElement(QueryClientProvider, { client: queryClient }, child)
    );
  });
  // Runtime safety: act() could theoretically fail without assigning.
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}

describe('discussion mutation pending state from the real MutationCache', () => {
  beforeEach(() => {
    trpcMock.addReaction.mockReset();
    trpcMock.removeReaction.mockReset();
    trpcMock.resolveThread.mockReset();
    trpcMock.unresolveThread.mockReset();
  });

  it('keeps reaction pending state across collapse unmount and re-expand and tracks every comment', async () => {
    const queryClient = createTestQueryClient();
    const firstGate = Promise.withResolvers<{ done: boolean }>();
    const secondGate = Promise.withResolvers<{ done: boolean }>();
    trpcMock.addReaction
      .mockReturnValueOnce(firstGate.promise)
      .mockReturnValueOnce(secondGate.promise);
    const holder: AddReactionHolder = {
      pendingCommentNodeIds: [],
      pendingWithoutCommentNodeId: false,
      mutate: null,
    };
    const probe = () => createElement(AddReactionProbe, { threadId: 'T1', holder });
    const renderer = await renderTree(queryClient, probe());

    await act(() => {
      holder.mutate?.({ commentNodeId: 'C1', content: 'THUMBS_UP' });
      holder.mutate?.({ commentNodeId: 'C2', content: 'THUMBS_UP' });
    });
    await waitFor(
      () =>
        holder.pendingCommentNodeIds.length === 2 &&
        holder.pendingCommentNodeIds.includes('C1') &&
        holder.pendingCommentNodeIds.includes('C2')
    );

    // Collapse unmounts the reaction subtree; re-expanding must still show both
    // in-flight reactions as pending from the mutation cache.
    await act(() => {
      renderer.update(createElement(QueryClientProvider, { client: queryClient }, null));
    });
    await act(() => {
      renderer.update(createElement(QueryClientProvider, { client: queryClient }, probe()));
    });
    await waitFor(
      () =>
        holder.pendingCommentNodeIds.length === 2 &&
        holder.pendingCommentNodeIds.includes('C1') &&
        holder.pendingCommentNodeIds.includes('C2')
    );

    firstGate.resolve({ done: true });
    await waitFor(
      () => holder.pendingCommentNodeIds.length === 1 && holder.pendingCommentNodeIds.includes('C2')
    );
    secondGate.resolve({ done: true });
    await waitFor(() => holder.pendingCommentNodeIds.length === 0);

    renderer.unmount();
    queryClient.clear();
  });

  it('keeps both pending resolve thread ids when concurrent resolves settle out of order', async () => {
    const queryClient = createTestQueryClient();
    const firstGate = Promise.withResolvers<null>();
    const secondGate = Promise.withResolvers<null>();
    trpcMock.resolveThread
      .mockReturnValueOnce(firstGate.promise)
      .mockReturnValueOnce(secondGate.promise);
    const holder: ResolveHolder = {
      pendingThreadIds: [],
      pendingWithoutThreadId: false,
      mutate: null,
    };
    const renderer = await renderTree(queryClient, createElement(ResolveProbe, { holder }));

    await act(() => {
      holder.mutate?.({ threadId: 'T1' });
      holder.mutate?.({ threadId: 'T2' });
    });
    await waitFor(
      () =>
        holder.pendingThreadIds.length === 2 &&
        holder.pendingThreadIds.includes('T1') &&
        holder.pendingThreadIds.includes('T2')
    );

    firstGate.resolve(null);
    await waitFor(
      () => holder.pendingThreadIds.length === 1 && holder.pendingThreadIds.includes('T2')
    );
    secondGate.resolve(null);
    await waitFor(() => holder.pendingThreadIds.length === 0);

    renderer.unmount();
    queryClient.clear();
  });
});
