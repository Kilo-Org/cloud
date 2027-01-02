/* eslint-disable max-lines -- the composer suite covers the draft clear rules and the provider-arm anchored post in one cohesive file */
// Clear-rule coverage for the comment composer's durable draft. The composer
// clears its draft on three committed outcomes — comment post, add-to-review,
// and a confirmed discard — and keeps it on a dismissed-without-confirmation
// discard. The confirm request is captured so the test can drive the
// discard gate's confirm.
//
// The composer is mounted by calling it as a plain function (no renderer), so
// the React hook primitives are stubbed, mirroring pr-merge-sheet.test.tsx.

import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import type * as ProviderPrRefModule from '@/lib/pr-review/provider-pr-ref';
import type * as ReactI18next from 'react-i18next';
import { PrReviewCommentComposer } from './pr-review-comment-composer';
import { clearDraft, saveDraft } from '@/lib/persist/drafts';
import { providerPrRefKey } from '@/lib/pr-review/provider-pr-ref';

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => {
      const i18n = actual.getI18n();
      return { t: i18n.t.bind(i18n), i18n };
    },
  };
});

type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
};

const {
  confirmRequests,
  createCommentMocks,
  draftFlushState,
  draftLoadState,
  providerScopeState,
  surfaceFeedback,
} = vi.hoisted(() => ({
  confirmRequests: [] as ConfirmRequest[],
  createCommentMocks: {
    mutateAsync: vi.fn<() => Promise<unknown>>(),
  },
  draftFlushState: { lastEntityKey: '' },
  draftLoadState: { entityKey: '' },
  providerScopeState: {
    value: null as null | {
      ref: { platform: 'gitlab'; projectPath: string; mrIid: number };
      organizationId: string | null;
    },
  },
  surfaceFeedback: {
    begin: () => ({ abandon: vi.fn(), fail: vi.fn(), owns: () => true, succeed: vi.fn() }),
    clearWhere: vi.fn(),
  },
}));

vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (request: ConfirmRequest) => {
      confirmRequests.push(request);
    },
    dialog: null,
  }),
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useState: vi.fn(
      <T,>(initial: T) => [initial, vi.fn() as () => void] as [T, (value: T) => void]
    ),
    useMemo: vi.fn(<T,>(factory: () => T) => factory()),
    useRef: vi.fn(<T,>(initial: T) => {
      const ref: React.RefObject<T> = { current: initial };
      return ref;
    }),
    useEffect: vi.fn((effect: React.EffectCallback) => {
      effect();
    }),
    useCallback: vi.fn(<T extends (...args: never[]) => unknown>(fn: T) => fn),
  };
});

vi.mock('react-native', () => ({
  Keyboard: { addListener: vi.fn(() => ({ remove: vi.fn() })) },
  ScrollView: 'ScrollView',
  View: 'View',
  TextInput: 'TextInput',
  Platform: { OS: 'ios' },
}));

vi.mock('expo-crypto', () => ({
  randomUUID: () => 'not-used',
}));

vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: 'Light' },
  NotificationFeedbackType: { Success: 'Success' },
}));

vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

vi.mock('@/components/pr-review/pr-form-sheet-chrome', () => ({
  PrFormSheetHeader: 'PrFormSheetHeader',
  useFormSheetKeyboardVisible: () => false,
}));

vi.mock('@/components/pr-review/composer-inline-error', () => ({
  ComposerInlineError: 'ComposerInlineError',
}));

// The composer reads the connectivity snapshot and its own surface phase
// through adapters whose real modules reach native code (NetInfo) or need a
// React dispatcher (useSyncExternalStore); the plain-function mount below
// stubs the React primitives instead of rendering.
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  connectionRefusesWrites: () => false,
  getCommittedConnectivityStatus: () => 'online',
  useOfflineBannerState: () => false,
  useCommittedConnectivityStatus: () => 'online',
}));

vi.mock('@/lib/hooks/use-surface-feedback', () => ({
  useSurfaceFeedback: () => ({
    feedback: { status: 'idle' },
    failure: null,
    begin: surfaceFeedback.begin,
    clearWhere: surfaceFeedback.clearWhere,
  }),
}));

vi.mock('@/lib/pr-review/provider-pr-ref', async importOriginal => {
  const actual = await importOriginal<typeof ProviderPrRefModule>();
  return { ...actual, useProviderPrScopeOrNull: () => providerScopeState.value };
});

vi.mock('@/components/pr-review/pr-review-comment-composer-parts', () => ({
  CommentBodyField: 'CommentBodyField',
  ComposerFooter: 'ComposerFooter',
  composerRangeLabel: (line: number, startLine?: number) =>
    startLine !== undefined && startLine !== line ? `L${startLine}–L${line}` : `L${line}`,
  ContextPreview: 'ContextPreview',
}));

vi.mock('@/components/pr-review/discussion/reply-input', () => ({
  ensureTermsAcceptedOutcome: vi.fn().mockResolvedValue({ kind: 'accepted' as const }),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'u1', isLoading: false }),
}));

vi.mock('@/lib/persist/drafts', () => ({
  saveDraft: vi.fn(),
  clearDraft: vi.fn(),
  prCommentDraftKey: vi.fn(() => 'pr-comment:key'),
  prReplyDraftKey: vi.fn(),
  prMergeDraftKey: vi.fn(),
}));

vi.mock('@/lib/persist/use-draft-load', () => ({
  useFencedDraftLoad: (args: { entityKey: string }) => {
    draftLoadState.entityKey = args.entityKey;
    return { settled: true, value: null };
  },
}));

vi.mock('@/lib/persist/use-draft-flush', () => ({
  useDraftFlushOnBackground: (_userId: string | undefined, entityKey: string) => {
    draftFlushState.lastEntityKey = entityKey;
  },
}));

vi.mock('@/lib/pr-review/build-suggestion-fence', () => ({
  buildSuggestionFence: () => null,
}));

vi.mock('@/lib/pr-review/diff-selection-bridge', () => ({
  getDiffSelection: () => null,
}));

vi.mock('@/lib/pr-review/pending-review-provider', () => ({
  usePendingReview: () => ({
    items: [],
    addComment: vi.fn(),
    updateComment: vi.fn(),
    removeComment: vi.fn(),
    clear: vi.fn(),
  }),
}));

vi.mock('@/lib/pr-review/use-pr-review-mutations', () => ({
  useCreateReviewCommentMutation: () => ({
    mutateAsync: createCommentMocks.mutateAsync,
  }),
}));

const baseProps = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  mode: { kind: 'create', headSha: 'a'.repeat(40) } as const,
  path: 'src/a.ts',
  side: 'RIGHT' as const,
  line: 10,
  title: 'Comment',
  eyebrow: 'octocat/hello#1',
  onDismiss: vi.fn(),
};

function findByType(node: unknown, type: string): React.ReactElement | null {
  if (React.isValidElement(node)) {
    const element = node;
    if (element.type === type) {
      return element;
    }
    const children = (element.props as Record<string, unknown>).children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const found = findByType(child, type);
        if (found) {
          return found;
        }
      }
    } else if (children !== undefined && children !== null) {
      const found = findByType(children, type);
      if (found) {
        return found;
      }
    }
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByType(child, type);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function mountComposer(): React.ReactElement {
  // eslint-disable-next-line new-cap
  return PrReviewCommentComposer(baseProps);
}

function typeBody(element: React.ReactElement, text: string): void {
  const field = findByType(element, 'CommentBodyField');
  if (!field) {
    throw new Error('CommentBodyField not found');
  }
  (field.props as { onChangeText?: (value: string) => void }).onChangeText?.(text);
}

function footerProp(element: React.ReactElement, prop: string): (() => void) | undefined {
  const footer = findByType(element, 'ComposerFooter');
  if (!footer) {
    throw new Error('ComposerFooter not found');
  }
  return (footer.props as Record<string, (() => void) | undefined>)[prop];
}

async function flushMicrotasks(): Promise<void> {
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

describe('PrReviewCommentComposer draft clear rules', () => {
  beforeEach(() => {
    confirmRequests.length = 0;
    createCommentMocks.mutateAsync.mockReset();
    draftFlushState.lastEntityKey = '';
    draftLoadState.entityKey = '';
    providerScopeState.value = null;
    vi.clearAllMocks();
  });

  it('clears the draft on add-to-review', () => {
    const element = mountComposer();
    typeBody(element, 'hello');
    footerProp(element, 'onAddToReview')?.();

    expect(clearDraft).toHaveBeenCalledWith('u1', 'pr-comment:key');
  });

  it('clears the draft on a successful comment post', async () => {
    createCommentMocks.mutateAsync.mockResolvedValueOnce({});
    const element = mountComposer();
    typeBody(element, 'hello');
    footerProp(element, 'onCommentNow')?.();
    await flushMicrotasks();

    // The GitHub arm keeps its exact pre-s6 variables: the position rides
    // the flat input fields, never the provider `anchor` shape (c3).
    expect(createCommentMocks.mutateAsync).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      body: 'hello',
      path: 'src/a.ts',
      line: 10,
      side: 'RIGHT',
      commitSha: 'a'.repeat(40),
    });
    expect(clearDraft).toHaveBeenCalledWith('u1', 'pr-comment:key');
  });

  it('clears the draft on a confirmed discard', () => {
    const element = mountComposer();
    typeBody(element, 'hello');
    footerProp(element, 'onCancel')?.();

    expect(confirmRequests.at(-1)).toMatchObject({
      confirmLabel: 'Discard',
      cancelLabel: 'Keep editing',
    });
    confirmRequests.at(-1)?.onConfirm();

    expect(clearDraft).toHaveBeenCalledWith('u1', 'pr-comment:key');
  });

  it('does not clear the draft when the discard gate is dismissed without confirming', () => {
    const element = mountComposer();
    typeBody(element, 'hello');
    footerProp(element, 'onCancel')?.();

    // The gate presented the keep-editing / discard choice; taking the safe
    // choice (never confirming) leaves the durable draft intact.
    expect(confirmRequests.at(-1)?.cancelLabel).toBe('Keep editing');

    expect(clearDraft).not.toHaveBeenCalled();
  });
});

describe('PrReviewCommentComposer provider arm (s6)', () => {
  // A GitLab MR with the same owner/repo/number triple as the GitHub
  // fixtures: the folded draft key and the anchored post must differ from
  // the GitHub arm in both bytes.
  const gitlabRef = { platform: 'gitlab' as const, projectPath: 'octocat/hello', mrIid: 1 };
  const providerProps = { ...baseProps, prRef: gitlabRef };

  function mountProviderComposer(): React.ReactElement {
    // eslint-disable-next-line new-cap
    return PrReviewCommentComposer(providerProps);
  }

  beforeEach(() => {
    createCommentMocks.mutateAsync.mockReset();
    draftFlushState.lastEntityKey = '';
    draftLoadState.entityKey = '';
    providerScopeState.value = null;
    vi.clearAllMocks();
  });

  it('posts the tapped diff position as the real anchor through the provider arm (c3)', async () => {
    createCommentMocks.mutateAsync.mockResolvedValueOnce({});
    const element = mountProviderComposer();
    typeBody(element, 'hello');
    footerProp(element, 'onCommentNow')?.();
    await flushMicrotasks();

    expect(createCommentMocks.mutateAsync).toHaveBeenCalledWith({
      body: 'hello',
      anchor: { path: 'src/a.ts', side: 'RIGHT', line: 10 },
    });
  });

  it('carries a multi-line range into the anchor (c3)', async () => {
    createCommentMocks.mutateAsync.mockResolvedValueOnce({});
    // eslint-disable-next-line new-cap
    const element = PrReviewCommentComposer({
      ...providerProps,
      startLine: 8,
    });
    typeBody(element, 'hello');
    footerProp(element, 'onCommentNow')?.();
    await flushMicrotasks();

    expect(createCommentMocks.mutateAsync).toHaveBeenCalledWith({
      body: 'hello',
      anchor: { path: 'src/a.ts', side: 'RIGHT', line: 10, startLine: 8 },
    });
  });

  it('keeps the provider comment out of the pending queue path (comment now is direct)', () => {
    createCommentMocks.mutateAsync.mockResolvedValueOnce({});
    const element = mountProviderComposer();
    typeBody(element, 'hello');
    footerProp(element, 'onAddToReview')?.();

    // Add-to-review stays provider-agnostic: the queue is local and the
    // submit sheet folds it into the review body later.
    expect(createCommentMocks.mutateAsync).not.toHaveBeenCalled();
  });

  it('folds the provider ref identity and personal scope into the durable comment draft key', () => {
    const element = mountProviderComposer();
    typeBody(element, 'hello');
    footerProp(element, 'onAddToReview')?.();

    const legacyKey = `pr-comment:key@${providerPrRefKey(gitlabRef)}`;
    const expected = `${legacyKey}@org:null`;
    expect(draftLoadState.entityKey).toBe(expected);
    expect(draftFlushState.lastEntityKey).toBe(expected);
    expect(saveDraft).toHaveBeenCalledWith('u1', expected, 'hello');
    expect(clearDraft).toHaveBeenCalledWith('u1', expected);
    expect(expected).not.toBe(legacyKey);
  });

  it('isolates unhinted GitLab drafts across organization scopes', () => {
    const legacyKey = `pr-comment:key@${providerPrRefKey(gitlabRef)}`;
    const keys = ([null, 'org-a', 'org-b'] as const).map(organizationId => {
      providerScopeState.value = { ref: gitlabRef, organizationId };
      const element = mountProviderComposer();
      typeBody(element, 'hello');
      footerProp(element, 'onAddToReview')?.();

      const expected = `${legacyKey}@org:${JSON.stringify(organizationId)}`;
      expect(draftLoadState.entityKey).toBe(expected);
      expect(draftFlushState.lastEntityKey).toBe(expected);
      expect(saveDraft).toHaveBeenLastCalledWith('u1', expected, 'hello');
      expect(clearDraft).toHaveBeenLastCalledWith('u1', expected);
      expect(expected).not.toBe(legacyKey);
      return expected;
    });

    expect(new Set(keys).size).toBe(3);
  });
});
