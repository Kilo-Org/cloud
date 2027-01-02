import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { providerPrScopedKey } from '@kilocode/app-shared/provider-review';

import { act, TestRenderer } from '@/test/renderer';

import { saveDraft } from '@/lib/persist/drafts';
import type * as PendingReviewProviderModule from '@/lib/pr-review/pending-review-provider';
import {
  pendingReviewDraftKey,
  providerPendingReviewDraftKey,
} from '@/lib/pr-review/pending-review-provider';
import { type PrReviewRouteSurface } from '@/lib/pr-review/pr-review-copy-fixture-route';

import { PrReviewRouteFixture } from './pr-review-route-fixture';

type FixtureState = {
  route: { params: Record<string, unknown> };
  captured: { draftEntityKey: string | null };
};

const { route, captured } = vi.hoisted<FixtureState>(() => ({
  route: { params: {} },
  captured: { draftEntityKey: null },
}));

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => route.params,
  useRouter: () => ({ back: vi.fn() }),
}));
vi.mock('@/components/invalid-route-state', () => ({ InvalidRouteState: 'InvalidRouteState' }));
vi.mock('@/components/pr-review/discussion/pr-comment-edit-sheet', () => ({
  PrCommentEditSheet: 'PrCommentEditSheet',
}));
vi.mock('@/components/pr-review/discussion/pr-conversation-comment-composer', () => ({
  PrConversationCommentComposer: 'PrConversationCommentComposer',
}));
vi.mock('@/components/pr-review/pr-review-comment-composer-screen', () => ({
  PrReviewCommentComposerScreen: 'PrReviewCommentComposerScreen',
}));
vi.mock('@/components/pr-review/pr-review-file-navigator-screen', () => ({
  PrReviewFileNavigatorScreen: 'PrReviewFileNavigatorScreen',
}));
vi.mock('@/components/pr-review/pr-review-merge-screen', () => ({
  PrReviewMergeScreen: 'PrReviewMergeScreen',
}));
vi.mock('@/components/pr-review/pr-review-review-submit-screen', () => ({
  PrReviewReviewSubmitScreen: 'PrReviewReviewSubmitScreen',
}));
vi.mock('@/components/use-feedback-prompt', async () => {
  const { createElement: h, Fragment } = await import('react');
  return {
    FeedbackPromptProvider: ({ children }: { children: ReactNode }) => h(Fragment, null, children),
  };
});
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'review-copy-fixture', isLoading: false }),
}));
vi.mock('@/lib/persist/drafts', () => ({
  clearDraft: vi.fn(),
  flushDraft: vi.fn(),
  loadDraft: vi.fn(() => Promise.resolve(null)),
  prCommentDraftKey: () => 'pr-comment-key',
  prConversationCommentDraftKey: () => 'pr-conversation-key',
  prReviewDraftKey: (owner: string, repo: string, number: number) =>
    `pr-review:${owner}/${repo}#${number}`,
  saveDraft: vi.fn(),
}));
vi.mock('@/lib/persist/use-draft-flush', () => ({ useDraftFlushOnBackground: vi.fn() }));
vi.mock('@/lib/pr-review/file-navigator-bridge', () => ({
  subscribeFileNavigatorRequest: vi.fn(() => () => undefined),
}));
vi.mock('@/lib/pr-review/pr-review-copy-fixture-route', () => ({ LONG_BODY: '' }));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/pr-review/pending-review-provider', async () => {
  const actual = await vi.importActual<typeof PendingReviewProviderModule>(
    '@/lib/pr-review/pending-review-provider'
  );
  const { createElement: h, Fragment: f } = await import('react');
  return {
    ...actual,
    PendingReviewProvider: ({
      children,
      draftEntityKey,
    }: {
      children?: ReactNode;
      draftEntityKey?: string;
    }) => {
      captured.draftEntityKey = draftEntityKey ?? null;
      return h(f, null, children);
    },
  };
});

let renderer: TestRenderer.ReactTestRenderer | null = null;

function mount(
  params: Record<string, unknown>,
  surface: PrReviewRouteSurface = 'screen-merge'
): void {
  route.params = params;
  captured.draftEntityKey = null;
  act(() => {
    renderer = TestRenderer.create(createElement(PrReviewRouteFixture, { surface }));
  });
}

async function mountAsync(
  params: Record<string, unknown>,
  surface: PrReviewRouteSurface
): Promise<void> {
  route.params = params;
  captured.draftEntityKey = null;
  await act(() => {
    renderer = TestRenderer.create(createElement(PrReviewRouteFixture, { surface }));
  });
}

beforeEach(() => {
  route.params = {};
  captured.draftEntityKey = null;
  vi.mocked(saveDraft).mockClear();
});

afterEach(() => {
  renderer?.unmount();
  renderer = null;
});

describe('PR-review route fixture pending-review draft key', () => {
  it('keeps the legacy GitHub bytes through the canonical provider helper', () => {
    mount({ owner: 'Kilo-Org', repo: 'Cloud', number: '42' });

    expect(captured.draftEntityKey).toBe(pendingReviewDraftKey('Kilo-Org', 'Cloud', 42));
    expect(captured.draftEntityKey).toBe('pr-review:kilo-org/cloud#42');
  });

  it('uses the provider-scoped key for a GitLab MR including its instance', () => {
    mount({
      platform: 'gitlab',
      identity: ['group', 'app', '7'],
      instance: 'https://gitlab.example.com',
    });

    expect(captured.draftEntityKey).toBe(
      providerPendingReviewDraftKey({
        platform: 'gitlab',
        projectPath: 'group/app',
        mrIid: 7,
        instanceHint: 'https://gitlab.example.com',
      })
    );
    expect(captured.draftEntityKey).not.toBe(pendingReviewDraftKey('group', 'app', 7));

    renderer?.unmount();
    renderer = null;
    mount({
      platform: 'gitlab',
      identity: ['group', 'app', '7'],
      instance: 'https://gitlab.com',
    });
    expect(captured.draftEntityKey).not.toBe(
      providerPendingReviewDraftKey({
        platform: 'gitlab',
        projectPath: 'group/app',
        mrIid: 7,
        instanceHint: 'https://gitlab.example.com',
      })
    );
  });

  it('uses the provider-scoped key for a Bitbucket PR', () => {
    mount({ platform: 'bitbucket', identity: ['acme', 'app', '11'] });

    expect(captured.draftEntityKey).toBe(
      providerPendingReviewDraftKey({
        platform: 'bitbucket',
        workspace: 'acme',
        repoSlug: 'app',
        prId: 11,
      })
    );
    expect(captured.draftEntityKey).not.toBe(pendingReviewDraftKey('acme', 'app', 11));
  });

  it('seeds conversation drafts with the canonical provider-scoped key and inline comment drafts with its organization-scoped key', async () => {
    const ref = {
      platform: 'gitlab' as const,
      projectPath: 'group/app',
      mrIid: 7,
      instanceHint: 'https://gitlab.example.com',
    };
    const baseParams = {
      platform: 'gitlab',
      identity: ['group', 'app', '7'],
      instance: 'https://gitlab.example.com',
      state: 'long',
    };

    await mountAsync(baseParams, 'screen-conversation-comment');
    const scopedConversationKey = providerPrScopedKey(ref, 'pr-conversation-key');
    expect(saveDraft).toHaveBeenCalledWith(
      'review-copy-fixture',
      `${scopedConversationKey}@org:null`,
      expect.any(String)
    );
    expect(saveDraft).not.toHaveBeenCalledWith(
      'review-copy-fixture',
      scopedConversationKey,
      expect.any(String)
    );
    renderer?.unmount();
    renderer = null;

    vi.mocked(saveDraft).mockClear();
    await mountAsync(
      { ...baseParams, path: 'src/index.ts', side: 'RIGHT', line: '12' },
      'screen-comment-composer'
    );
    const scopedCommentKey = providerPrScopedKey(ref, 'pr-comment-key');
    expect(saveDraft).toHaveBeenCalledWith(
      'review-copy-fixture',
      `${scopedCommentKey}@org:null`,
      expect.any(String)
    );
    expect(saveDraft).not.toHaveBeenCalledWith(
      'review-copy-fixture',
      scopedCommentKey,
      expect.any(String)
    );
  });
});
