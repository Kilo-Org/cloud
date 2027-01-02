/* eslint-disable promise/prefer-await-to-callbacks -- exercises work scheduled through the native idle callback */
/* eslint-disable max-lines -- the submit suite covers queue retention, the footer preference, and the refused-submit wording wiring in one cohesive file */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake mutation and drafts factories settle without await because they resolve immediately */
import { type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrReviewSubmit } from './pr-review-submit';
import { FeedbackPromptProvider } from '@/components/use-feedback-prompt';
import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';
import {
  type PendingReviewItem,
  PendingReviewProvider,
  usePendingReview,
} from '@/lib/pr-review/pending-review-provider';

const submitMutationMock = vi.hoisted(() => ({
  mutateAsync: vi.fn(async (): Promise<unknown> => undefined),
  error: null as Error | null,
}));

const feedbackMock = vi.hoisted(() => ({
  maybeAskAfterSuccessfulOutcome: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('@/lib/pr-review/use-pr-review-mutations', () => ({
  useSubmitReviewMutation: () => ({
    mutateAsync: submitMutationMock.mutateAsync,
    isPending: false,
    error: submitMutationMock.error,
  }),
}));

const footerPreferenceMock = vi.hoisted(() => ({
  hasLoaded: true,
  prReviewFooter: false,
}));

vi.mock('@/lib/hooks/use-pr-review-footer-preference', () => ({
  usePrReviewFooterPreference: () => footerPreferenceMock,
}));

vi.mock('@/components/pr-review/discussion/reply-input', () => ({
  ensureTermsAcceptedOutcome: vi.fn(async () => ({ kind: 'accepted' as const })),
}));

vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));

vi.mock('@/lib/persist/drafts', () => ({
  loadDraft: vi.fn(async (): Promise<unknown> => null),
  saveDraft: vi.fn(async (): Promise<void> => undefined),
  clearDraft: vi.fn(async (): Promise<void> => undefined),
  prReviewDraftKey: (owner: string, repo: string, number: number) =>
    `pr-review:${owner}/${repo}#${number}`,
}));

vi.mock('@/lib/persist/use-draft-flush', () => ({
  useDraftFlushOnBackground: vi.fn(),
}));

// `mutation-error-display` imports the PR operation-ledger helpers, which
// import `expo-crypto` (and transitively expo-modules-core). Mock it so this
// suite stays node-only, same as the other ledger pure tests.
vi.mock('expo-crypto', () => ({
  randomUUID: () => 'not-used-in-pure-tests',
}));

vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  Keyboard: { addListener: () => ({ remove: vi.fn() }) },
  Platform: { OS: 'ios' },
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  View: 'View',
}));

vi.mock('@/components/pr-review/pr-form-sheet-chrome', () => ({
  PrFormSheetFooter: 'PrFormSheetFooter',
  PrFormSheetHeader: 'PrFormSheetHeader',
  useFormSheetKeyboardVisible: () => false,
}));
vi.mock('@/components/pr-review/review-event-chips', () => ({
  ReviewEventChips: 'ReviewEventChips',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6F6A61' }),
}));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/pr-review/pr-review-pending-comment-row', () => ({
  focusAfterPendingCommentRemoval: vi.fn(),
  PendingQueueHint: 'PendingQueueHint',
  PrReviewPendingCommentRow: 'PrReviewPendingCommentRow',
  ReviewSummaryField: 'ReviewSummaryField',
}));
vi.mock('@/components/pr-review/pr-review-reconnect-notice', () => ({
  PrReviewReconnectNotice: 'PrReviewReconnectNotice',
}));
vi.mock('@/lib/feedback', () => ({
  maybeAskAfterSuccessfulOutcome: feedbackMock.maybeAskAfterSuccessfulOutcome,
  showFeedbackPrompt: vi.fn(),
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1' }),
}));

const ITEM_FRESH_A: PendingReviewItem = {
  id: 'fresh-a',
  path: 'src/a.ts',
  side: 'RIGHT',
  line: 1,
  body: 'A',
  commitSha: 'head-1',
};
const ITEM_FRESH_B: PendingReviewItem = {
  id: 'fresh-b',
  path: 'src/b.ts',
  side: 'RIGHT',
  line: 2,
  body: 'B',
  commitSha: 'head-1',
};
const ITEM_STALE: PendingReviewItem = {
  id: 'stale-c',
  path: 'src/c.ts',
  side: 'RIGHT',
  line: 3,
  body: 'C',
  commitSha: 'head-0',
};

let latestItems: PendingReviewItem[] = [];
let addCommentFn: ((item: PendingReviewItem) => void) | null = null;
/** Stable across the re-renders one test drives, so a dismissal is observable. */
const dismissMock = vi.fn(() => undefined);

function Consumer() {
  const value = usePendingReview();
  latestItems = value.items;
  addCommentFn = value.addComment;
  return null;
}

const SUBMIT_TITLE = 'Submit review';

const GITLAB_REF: ProviderPrRef = {
  platform: 'gitlab',
  projectPath: 'acme/kilo',
  mrIid: 42,
};

const BITBUCKET_REF: ProviderPrRef = {
  platform: 'bitbucket',
  workspace: 'acme',
  repoSlug: 'kilo',
  prId: 42,
};

function submitSheet(prRef?: ProviderPrRef): ReactElement {
  // The sheet requests the post-submit prompt through the
  // FeedbackPromptProvider host mounted by the PR-review layout, so the
  // mount mirrors that wiring.
  return (
    <FeedbackPromptProvider>
      <PendingReviewProvider>
        <Consumer />
        <PrReviewSubmit
          owner="acme"
          repo="kilo"
          number={42}
          headSha="head-1"
          title={SUBMIT_TITLE}
          eyebrow="acme/kilo#42"
          prRef={prRef}
          onDismiss={dismissMock}
        />
      </PendingReviewProvider>
    </FeedbackPromptProvider>
  );
}

function mount(prRef?: ProviderPrRef): TestRenderer.ReactTestRenderer {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  act(() => {
    renderer = TestRenderer.create(submitSheet(prRef));
  });
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition
  if (!renderer) {
    throw new Error('Failed to mount PrReviewSubmit');
  }
  return renderer;
}

/**
 * Re-render the sheet after the mocked mutation's error changed. The real
 * hook re-renders its consumer when the mutation settles; this mock returns a
 * plain snapshot, so the test has to drive that render itself.
 */
function update(renderer: TestRenderer.ReactTestRenderer, prRef?: ProviderPrRef): void {
  act(() => {
    renderer.update(submitSheet(prRef));
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

function submitOnPress(
  renderer: TestRenderer.ReactTestRenderer,
  label = 'Submit 2 of 3 comments'
): () => void {
  const button = renderer.root.findAll(node => node.props.accessibilityLabel === label)[0];
  if (!button) {
    throw new Error(`Submit button not found: ${label}`);
  }
  return button.props.onPress as () => void;
}

function findSubmitButton(renderer: TestRenderer.ReactTestRenderer): Record<string, unknown> {
  const button = renderer.root.findAll(node => Object.hasOwn(node.props, 'loading'))[0];
  if (!button) {
    throw new Error('Submit button not found');
  }
  return button.props as Record<string, unknown>;
}

function findSummaryField(renderer: TestRenderer.ReactTestRenderer): Record<string, unknown> {
  const summary = renderer.root.findAll(node => Object.hasOwn(node.props, 'defaultValue'))[0];
  if (!summary) {
    throw new Error('Summary field not found');
  }
  return summary.props as Record<string, unknown>;
}

beforeEach(() => {
  vi.stubGlobal('requestIdleCallback', (callback: () => void) => {
    callback();
    return 1;
  });
  latestItems = [];
  addCommentFn = null;
  dismissMock.mockReset();
  dismissMock.mockImplementation(() => undefined);
  submitMutationMock.mutateAsync.mockReset();
  submitMutationMock.mutateAsync.mockResolvedValue(undefined);
  submitMutationMock.error = null;
  feedbackMock.maybeAskAfterSuccessfulOutcome.mockReset();
  feedbackMock.maybeAskAfterSuccessfulOutcome.mockResolvedValue(undefined);
  footerPreferenceMock.hasLoaded = true;
  footerPreferenceMock.prReviewFooter = false;
});
afterEach(() => vi.unstubAllGlobals());

describe('PrReviewSubmit queue retention', () => {
  it('keeps every queued item when a submit fails', async () => {
    submitMutationMock.mutateAsync.mockRejectedValueOnce(new Error('network down'));
    const renderer = mount();

    act(() => {
      addCommentFn?.(ITEM_FRESH_A);
      addCommentFn?.(ITEM_FRESH_B);
      addCommentFn?.(ITEM_STALE);
    });
    expect(latestItems.map(item => item.id)).toEqual(['fresh-a', 'fresh-b', 'stale-c']);

    act(() => {
      submitOnPress(renderer)();
    });
    await flush();

    // A failed submit reaches the catch path, which drains nothing: the fresh
    // and stale items all stay queued, with no optimistic removal.
    expect(submitMutationMock.mutateAsync).toHaveBeenCalledTimes(1);
    expect(latestItems.map(item => item.id)).toEqual(['fresh-a', 'fresh-b', 'stale-c']);
    expect(feedbackMock.maybeAskAfterSuccessfulOutcome).not.toHaveBeenCalled();
  });

  it('removes only the fresh items on success, leaving stale items queued', async () => {
    const renderer = mount();

    act(() => {
      addCommentFn?.(ITEM_FRESH_A);
      addCommentFn?.(ITEM_FRESH_B);
      addCommentFn?.(ITEM_STALE);
    });

    act(() => {
      submitOnPress(renderer)();
    });
    await flush();

    // Success removes exactly the fresh ids; the stale item stays queued and
    // no feedback prompt fires (stale still needs attention).
    expect(submitMutationMock.mutateAsync).toHaveBeenCalledTimes(1);
    expect(latestItems.map(item => item.id)).toEqual(['stale-c']);
    expect(feedbackMock.maybeAskAfterSuccessfulOutcome).not.toHaveBeenCalled();
  });

  it('a full submit asks for feedback once', async () => {
    const renderer = mount();

    act(() => {
      addCommentFn?.(ITEM_FRESH_A);
      addCommentFn?.(ITEM_FRESH_B);
    });

    act(() => {
      submitOnPress(renderer, 'Submit review')();
    });
    await flush();

    // No stale items, so the sheet dismisses and the feedback prompt fires once.
    expect(submitMutationMock.mutateAsync).toHaveBeenCalledTimes(1);
    expect(latestItems.map(item => item.id)).toEqual([]);
    expect(feedbackMock.maybeAskAfterSuccessfulOutcome).toHaveBeenCalledTimes(1);
    // The second argument is the platform prompt surface the claim presents
    // through (`useFeedbackPrompt`): the native alert on iOS, the in-app dialog
    // on Android.
    expect(feedbackMock.maybeAskAfterSuccessfulOutcome).toHaveBeenCalledWith(
      'user-1',
      expect.any(Function)
    );
  });
});

describe('PrReviewSubmit footer preference', () => {
  it('prefills the platform footer and enables submit when the setting is on', () => {
    footerPreferenceMock.prReviewFooter = true;
    const renderer = mount();

    expect(findSummaryField(renderer).defaultValue).toBe(
      '\n\n---\nReviewed via the [Kilo iOS app](https://apps.apple.com/app/id6761193135)'
    );

    // hasSummary was set from the prefilled footer, so a comment review with no
    // queued comments is not blocked: the submit button is enabled.
    expect(findSubmitButton(renderer).disabled).toBe(false);
  });

  it('leaves the body empty and blocks submit when the setting is off', () => {
    footerPreferenceMock.prReviewFooter = false;
    const renderer = mount();

    expect(findSummaryField(renderer).defaultValue).toBe('');

    // No prefilled footer and no queued comments: the comment review is
    // blocked, so the submit button is disabled.
    expect(findSubmitButton(renderer).disabled).toBe(true);
  });
});

// ── c3: provider arm submits anchored comments ───────────────────────

describe('PrReviewSubmit provider arm (c3)', () => {
  function selectEvent(renderer: TestRenderer.ReactTestRenderer, event: string): void {
    const chips = renderer.root.findAll(node => String(node.type) === 'ReviewEventChips')[0];
    if (!chips) {
      throw new Error('Review event chips not found');
    }
    const onChange = chips.props.onChange;
    if (typeof onChange !== 'function') {
      throw new TypeError('Review event chips have no onChange prop');
    }
    act(() => {
      (onChange as (next: string) => void)(event);
    });
  }

  const ITEM_FRESH_RANGE: PendingReviewItem = {
    id: 'fresh-r',
    path: 'src/r.ts',
    side: 'LEFT',
    line: 8,
    startLine: 5,
    body: 'R',
    commitSha: 'head-1',
  };

  it('submits fresh pending items as a real anchored comments batch', async () => {
    const renderer = mount(GITLAB_REF);

    act(() => {
      addCommentFn?.(ITEM_FRESH_A);
      addCommentFn?.(ITEM_FRESH_B);
      addCommentFn?.(ITEM_STALE);
    });
    act(() => {
      submitOnPress(renderer)();
    });
    await flush();

    // The tapped positions ride the `comments` batch (event + items, no
    // summary typed); stale items are never sent and stay queued.
    expect(submitMutationMock.mutateAsync).toHaveBeenCalledWith({
      event: 'comment',
      comments: [
        { path: 'src/a.ts', side: 'RIGHT', line: 1, body: 'A' },
        { path: 'src/b.ts', side: 'RIGHT', line: 2, body: 'B' },
      ],
      expectedHeadSha: 'head-1',
    });
    expect(latestItems.map(item => item.id)).toEqual(['stale-c']);
  });

  it('carries a multi-line range into the comment item', async () => {
    const renderer = mount(GITLAB_REF);

    act(() => {
      addCommentFn?.(ITEM_FRESH_RANGE);
    });
    act(() => {
      submitOnPress(renderer, 'Submit review')();
    });
    await flush();

    expect(submitMutationMock.mutateAsync).toHaveBeenCalledWith({
      event: 'comment',
      comments: [{ path: 'src/r.ts', side: 'LEFT', line: 8, startLine: 5, body: 'R' }],
      expectedHeadSha: 'head-1',
    });
  });

  it('posts the summary alone when nothing is queued (empty state, no comments key)', async () => {
    footerPreferenceMock.prReviewFooter = true;
    const renderer = mount(GITLAB_REF);

    act(() => {
      submitOnPress(renderer, 'Submit review')();
    });
    await flush();

    expect(submitMutationMock.mutateAsync).toHaveBeenCalledWith({
      event: 'comment',
      body: '---\nReviewed via the [Kilo iOS app](https://apps.apple.com/app/id6761193135)',
      expectedHeadSha: 'head-1',
    });
  });

  it('keeps the summary as the review body beside the anchored batch', async () => {
    footerPreferenceMock.prReviewFooter = true;
    const renderer = mount(GITLAB_REF);

    act(() => {
      addCommentFn?.(ITEM_FRESH_A);
    });
    act(() => {
      submitOnPress(renderer, 'Submit review')();
    });
    await flush();

    expect(submitMutationMock.mutateAsync).toHaveBeenCalledWith({
      event: 'comment',
      body: '---\nReviewed via the [Kilo iOS app](https://apps.apple.com/app/id6761193135)',
      comments: [{ path: 'src/a.ts', side: 'RIGHT', line: 1, body: 'A' }],
      expectedHeadSha: 'head-1',
    });
  });

  it('sends the provider event matching the selected request-changes chip', async () => {
    const renderer = mount(GITLAB_REF);
    selectEvent(renderer, 'REQUEST_CHANGES');

    act(() => {
      addCommentFn?.(ITEM_FRESH_A);
    });
    act(() => {
      submitOnPress(renderer, 'Submit review')();
    });
    await flush();

    expect(submitMutationMock.mutateAsync).toHaveBeenCalledWith({
      event: 'request_changes',
      comments: [{ path: 'src/a.ts', side: 'RIGHT', line: 1, body: 'A' }],
      expectedHeadSha: 'head-1',
    });
  });

  it('sends the provider event matching the selected approve chip with the reviewed head SHA', async () => {
    const renderer = mount(GITLAB_REF);
    selectEvent(renderer, 'APPROVE');

    act(() => {
      submitOnPress(renderer, 'Submit review')();
    });
    await flush();

    expect(submitMutationMock.mutateAsync).toHaveBeenCalledWith({
      event: 'approve',
      expectedHeadSha: 'head-1',
    });
  });

  it('forwards the loaded head as expectedHeadSha for Bitbucket approvals', async () => {
    const renderer = mount(BITBUCKET_REF);
    selectEvent(renderer, 'APPROVE');

    act(() => {
      submitOnPress(renderer, 'Submit review')();
    });
    await flush();

    expect(submitMutationMock.mutateAsync).toHaveBeenCalledWith({
      event: 'approve',
      expectedHeadSha: 'head-1',
    });
  });

  it('omits expectedHeadSha for Bitbucket non-approval submits', async () => {
    const renderer = mount(BITBUCKET_REF);
    selectEvent(renderer, 'REQUEST_CHANGES');

    act(() => {
      submitOnPress(renderer, 'Submit review')();
    });
    await flush();

    expect(submitMutationMock.mutateAsync).toHaveBeenCalledWith({ event: 'request_changes' });
  });
});

// ── s6f: refused-submit wording ──────────────────────────────────────

/** Every string the mounted tree rendered inside a Text element. */
function renderedTexts(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root
    .findAll(node => typeof node.props.children === 'string')
    .map(node => node.props.children as string);
}

function badRequestError(): Error {
  return Object.assign(new Error('You cannot perform the requested action'), {
    data: { code: 'BAD_REQUEST' },
  });
}

describe('PrReviewSubmit refused-submit wording (s6f)', () => {
  it('words a rejected provider submit after the merge-request noun', () => {
    submitMutationMock.error = badRequestError();
    const renderer = mount(GITLAB_REF);
    const texts = renderedTexts(renderer);
    // A rejected review submit on a GitLab merge request must never read
    // "your own pull request".
    expect(
      texts.some(
        text =>
          text ===
          "This review can't be submitted as is. The merge request may have changed, or you can't review your own merge request."
      )
    ).toBe(true);
    expect(
      texts.some(
        text =>
          text ===
          "This review can't be submitted as is. The PR may have changed, or you can't review your own pull request."
      )
    ).toBe(false);
  });

  it('keeps the exact pre-s6 submit copy on the GitHub arm', () => {
    submitMutationMock.error = badRequestError();
    const renderer = mount();
    expect(
      renderedTexts(renderer).some(
        text =>
          text ===
          "This review can't be submitted as is. The PR may have changed, or you can't review your own pull request."
      )
    ).toBe(true);
  });
});

// ── reconnect latch ──────────────────────────────────────────────────

/** The precondition the server rejects a submit with once the connection expired. */
function reconnectError(): Error {
  return Object.assign(new Error('GitHub connection expired'), {
    data: { code: 'PRECONDITION_FAILED' },
  });
}

function forbiddenError(): Error {
  return Object.assign(new Error('You cannot perform the requested action'), {
    data: { code: 'FORBIDDEN' },
  });
}

/** The mocked notice node, whose props are the host contract under test. */
function findReconnectNotice(renderer: TestRenderer.ReactTestRenderer): Record<string, unknown> {
  const notice = renderer.root.findAll(node => String(node.type) === 'PrReviewReconnectNotice')[0];
  if (!notice) {
    throw new Error('Reconnect notice not found');
  }
  return notice.props as Record<string, unknown>;
}

/** The notice's callback, which the confirmed check the notice ran calls. */
function connectionRestored(renderer: TestRenderer.ReactTestRenderer): () => void {
  const callback = findReconnectNotice(renderer).onConnectionRestored;
  if (typeof callback !== 'function') {
    throw new TypeError('Reconnect notice has no onConnectionRestored prop');
  }
  return callback as () => void;
}

/** Queue two fresh comments and let a submit fail with `error`. */
async function failSubmit(renderer: TestRenderer.ReactTestRenderer, error: Error): Promise<void> {
  act(() => {
    addCommentFn?.(ITEM_FRESH_A);
    addCommentFn?.(ITEM_FRESH_B);
  });
  submitMutationMock.mutateAsync.mockRejectedValueOnce(error);
  act(() => {
    submitOnPress(renderer, 'Submit review')();
  });
  await flush();
  // The mocked hook returns its error as a snapshot, so the sheet only sees it
  // on the render after the settle that the real hook schedules itself.
  submitMutationMock.error = error;
  update(renderer);
}

describe('PrReviewSubmit reconnect latch', () => {
  it('blocks submit and keeps the queue when a submit fails on the expired connection', async () => {
    const renderer = mount();
    await failSubmit(renderer, reconnectError());

    // The latch owns the footer CTA, and the failed attempt drains nothing:
    // both queued comments stay available for the retry the notice enables.
    expect(findSubmitButton(renderer).disabled).toBe(true);
    expect(findReconnectNotice(renderer)).toBeDefined();
    expect(latestItems.map(item => item.id)).toEqual(['fresh-a', 'fresh-b']);
    expect(dismissMock).not.toHaveBeenCalled();
  });

  it('re-enables submit on the same queue once the notice confirms the connection', async () => {
    const renderer = mount();
    await failSubmit(renderer, reconnectError());
    expect(findSubmitButton(renderer).disabled).toBe(true);

    act(() => {
      connectionRestored(renderer)();
    });

    // The confirmed check clears only the latch: the queue is untouched, the
    // sheet stays open, and nothing is resubmitted on the user's behalf.
    expect(findSubmitButton(renderer).disabled).toBe(false);
    expect(latestItems.map(item => item.id)).toEqual(['fresh-a', 'fresh-b']);
    expect(dismissMock).not.toHaveBeenCalled();
    expect(submitMutationMock.mutateAsync).toHaveBeenCalledTimes(1);
  });

  it('keeps a forbidden refusal latched when a stale check confirms the connection', async () => {
    const renderer = mount();
    await failSubmit(renderer, reconnectError());
    // The check the notice started is still in flight when a newer attempt
    // fails for a reason a working connection cannot explain.
    const staleCallback = connectionRestored(renderer);
    submitMutationMock.error = forbiddenError();
    update(renderer);
    expect(findSubmitButton(renderer).disabled).toBe(true);

    act(() => {
      staleCallback();
    });

    expect(findSubmitButton(renderer).disabled).toBe(true);
  });
});
