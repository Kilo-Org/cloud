/* eslint-disable max-lines -- review verification wiring shares the header state suite. */
// The session changes header draws the capture time on its eyebrow line. This
// suite pins where that line comes from: reserved with a placeholder bar while
// a read is pending, reserved and blank after a read fails — the label can only
// return through a retry, so nothing pulses until one runs — the label once it
// answers, and no line at all only when the session settles without a capture
// and without a session diff — a reserved line there would leave the title above
// a gap no label ever fills.

import { type ComponentProps, createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ScreenHeader } from '@/components/screen-header';
import { SessionChangesScreen } from '@/components/session-changes/session-changes-screen';
import {
  EMPTY_SESSION_CHANGES_DRAFT,
  removeSessionChangesComment,
  sessionChangesAnchorForLine,
  sessionChangesCaptureForFile,
  type SessionChangesDraft,
  type SessionChangesSnapshot,
} from '@/lib/session-changes-review';

const state = vi.hoisted(() => ({
  data: {} satisfies Record<string, unknown>,
  file: {} satisfies Record<string, unknown>,
  review: {} satisfies Record<string, unknown>,
  dataCalls: [] as unknown[][],
  reviewCalls: [] as { setDraft?: (draft: unknown) => void; draft?: unknown }[],
}));

const platformMock = vi.hoisted(() => ({ OS: 'ios' as 'ios' | 'android' }));
const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
}));

const draftMocks = vi.hoisted(() => ({
  load: {
    settled: true,
    value: null as unknown,
  },
  loadCalls: [] as {
    userId?: string;
    isIdentityLoading: boolean;
    entityKey: string;
    validate?: (value: unknown) => boolean;
  }[],
  save: vi.fn(),
  clear: vi.fn(() => Promise.resolve(true)),
  flushCalls: [] as unknown[][],
}));

vi.mock('@/components/session-changes/use-session-changes-data', () => ({
  useSessionChangesData: (...args: unknown[]) => {
    state.dataCalls.push(args);
    return state.data;
  },
}));
vi.mock('@/components/session-changes/use-session-changes-file', () => ({
  useSessionChangesFile: () => state.file,
}));
vi.mock('@/components/session-changes/use-session-changes-review', () => ({
  useSessionChangesReview: (input: { setDraft?: (draft: unknown) => void; draft?: unknown }) => {
    state.reviewCalls.push(input);
    return state.review;
  },
}));
vi.mock('@/lib/persist/drafts', () => ({
  sessionChangesReviewDraftKey: (organizationId: string | undefined, workspaceScope: string) =>
    `session-changes-review:${organizationId ?? 'personal'}:${workspaceScope}`,
  saveDraft: draftMocks.save,
  clearDraft: draftMocks.clear,
}));
vi.mock('@/lib/persist/use-draft-flush', () => ({
  useDraftFlushOnBackground: (...args: unknown[]) => {
    draftMocks.flushCalls.push(args);
  },
}));
vi.mock('@/lib/persist/use-draft-load', () => ({
  useFencedDraftLoad: (input: {
    userId?: string;
    isIdentityLoading: boolean;
    entityKey: string;
    validate?: (value: unknown) => boolean;
  }) => {
    draftMocks.loadCalls.push(input);
    const valid =
      draftMocks.load.value === null ||
      input.validate === undefined ||
      input.validate(draftMocks.load.value);
    return {
      settled: draftMocks.load.settled,
      value: valid ? draftMocks.load.value : null,
    };
  },
}));
vi.mock('@/components/session-changes/session-changes-body', () => ({
  SessionChangesBody: 'SessionChangesBody',
}));
vi.mock('@/components/session-changes/session-changes-comment-dialog', () => ({
  SessionChangesCommentDialog: 'SessionChangesCommentDialog',
}));
vi.mock('@/components/session-changes/session-changes-review-sheet', () => ({
  SessionChangesReviewSheet: 'SessionChangesReviewSheet',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/icons', () => ({
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ChevronDown: 'ChevronDown',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  LogOut: 'LogOut',
  RefreshCw: 'RefreshCw',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({ foreground: '#000' }) }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ canGoBack: () => false }),
  useNavigationContainerRef: () => ({ addListener: () => () => undefined }),
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityMock,
  I18nManager: { isRTL: false },
  Platform: platformMock,
  StatusBar: { currentHeight: 24 },
  Pressable: 'Pressable',
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 800, fontScale: 1 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 34, left: 0, right: 0 }),
}));

type ScreenHeaderProps = ComponentProps<typeof ScreenHeader>;

/** The capture the read answered with, or `null` while it has none. */
type Capture = { revision: number; capturedAt: string; files: never[]; truncated: boolean };

const CAPTURE: Capture = {
  revision: 3,
  capturedAt: '2026-11-17T15:52:00.000Z',
  files: [],
  truncated: false,
};

/**
 * The read states the header decides on. A session with a Cloud Agent reads its
 * capture; a session without one reads the read-only session diff; and a read
 * that settled without either answers no capture time at all.
 */
function changesData({
  sessionPending = false,
  sessionError = false,
  cloudAgentSessionId = null,
  readOnly = false,
  changesPending = false,
  changesError = false,
  snapshot = null,
  legacy = {},
  legacyReauthorizationRequired = false,
  personalDiffAvailable = legacy.isError === true || legacy.isSuccess === true,
  cloudSession,
  organizationId,
}: {
  sessionPending?: boolean;
  sessionError?: boolean;
  cloudAgentSessionId?: string | null;
  readOnly?: boolean;
  changesPending?: boolean;
  changesError?: boolean;
  snapshot?: Capture | null;
  personalDiffAvailable?: boolean;
  legacyReauthorizationRequired?: boolean;
  legacy?: {
    isSuccess?: boolean;
    isPending?: boolean;
    isError?: boolean;
    data?: { kind: 'unavailable' };
  };
  cloudSession?: { userId: string; worktreeId?: string | null } | undefined;
  organizationId?: string;
}): Record<string, unknown> {
  return {
    sessionQuery: { isPending: sessionPending, isError: sessionError, refetch: vi.fn() },
    personalDiffAvailable,
    cloudAgentSessionId,
    readOnly,
    changesQuery: { isPending: changesPending, isError: changesError, refetch: vi.fn() },
    snapshot,
    legacyDiffQuery: {
      isSuccess: legacy.isSuccess ?? false,
      isPending: legacy.isPending ?? false,
      isError: legacy.isError ?? false,
      dataUpdatedAt: 1_760_000_000_000,
      data: legacy.data ?? (legacy.isSuccess ? { kind: 'files', files: [] } : undefined),
      refetch: vi.fn(),
    },
    legacyFiles: null,
    legacyReauthorizationRequired,
    reauthorizing: false,
    reauthorizeError: null,
    reauthorize: vi.fn(),
    feedback: { status: 'idle' },
    failure: null,
    refresh: vi.fn(),
    cloudSessionQuery: { isError: false, refetch: vi.fn() },
    cloudSession,
    organizationId,
    changesKey: [],
  };
}

const REVIEW_SESSION = 'workspace_00000000-0000-4000-8000-000000000010';
const REVIEW_SESSION_TWO = 'workspace_00000000-0000-4000-8000-000000000011';
const REVIEW_WORKTREE = 'worktree_11111111-1111-4111-8111-111111111111';
const REVIEW_PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\n');
const REVIEW_SNAPSHOT: SessionChangesSnapshot = {
  schemaVersion: 2,
  capturedAt: '2026-11-12T10:00:00.000Z',
  revision: 4,
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
  truncated: false,
  files: [
    {
      path: 'src/app.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      tracked: true,
      binary: false,
      countsComplete: true,
      revision: 4,
    },
  ],
};
const REVIEW_DRAFT_KEY = `session-changes-review:personal:worktree:${REVIEW_WORKTREE}:session:${REVIEW_SESSION}`;
const REVIEW_ORG_DRAFT_KEY = `session-changes-review:org-one:worktree:${REVIEW_WORKTREE}:session:${REVIEW_SESSION}`;
const REVIEW_SESSION_TWO_DRAFT_KEY = `session-changes-review:personal:worktree:${REVIEW_WORKTREE}:session:${REVIEW_SESSION_TWO}`;

function reviewDraft({
  id = 'comment-one',
  text = 'keep this guarded',
  userId = 'user-one',
  organizationId,
  worktreeId = REVIEW_WORKTREE,
  cloudAgentSessionId = REVIEW_SESSION,
}: {
  id?: string;
  text?: string;
  userId?: string;
  organizationId?: string;
  worktreeId?: string | null;
  cloudAgentSessionId?: string;
} = {}): SessionChangesDraft {
  const capture = sessionChangesCaptureForFile({
    userId,
    organizationId,
    cloudAgentSessionId,
    worktreeId,
    snapshot: REVIEW_SNAPSHOT,
    file: { path: 'src/app.ts' },
  });
  if (capture === null) {
    throw new Error('expected a review capture');
  }
  const anchored = sessionChangesAnchorForLine({
    capture,
    path: 'src/app.ts',
    patch: REVIEW_PATCH,
    line: { side: 'additions', lineNumber: 2 },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return { comments: [{ id, anchor: anchored.anchor, text }] };
}

function reviewData(overrides: Parameters<typeof changesData>[0] = {}): Record<string, unknown> {
  return changesData({
    cloudAgentSessionId: REVIEW_SESSION,
    cloudSession: { userId: 'user-one', worktreeId: REVIEW_WORKTREE },
    ...overrides,
  });
}

function latestReviewInput(): {
  draft: SessionChangesDraft;
  setDraft: (draft: SessionChangesDraft) => void;
} {
  const input = state.reviewCalls.at(-1);
  if (input === undefined || typeof input.setDraft !== 'function') {
    throw new Error('review hook did not render');
  }
  return input as {
    draft: SessionChangesDraft;
    setDraft: (draft: SessionChangesDraft) => void;
  };
}

beforeEach(() => {
  platformMock.OS = 'ios';
  accessibilityMock.announceForAccessibility.mockClear();
  state.dataCalls.length = 0;
  state.reviewCalls.length = 0;
  draftMocks.load.settled = true;
  draftMocks.load.value = null;
  draftMocks.loadCalls.length = 0;
  draftMocks.flushCalls.length = 0;
  draftMocks.save.mockClear();
  draftMocks.clear.mockClear();
  state.data = changesData({});
  state.file = {
    capture: null,
    fileQuery: { isPending: false, isError: false, refetch: vi.fn() },
    commentsForFile: [],
    patchState: { kind: 'idle' },
  };
  state.review = {
    dialog: null,
    commentTarget: null,
    commentError: undefined,
    sendError: undefined,
    reviewOpen: false,
    sent: false,
    sending: false,
    commentStatuses: new Map(),
    reviewBlock: null,
    initialCommentText: '',
    setReviewOpen: vi.fn(),
    setSendError: vi.fn(),
    resetCommentError: vi.fn(),
    openComment: vi.fn(),
    submitComment: vi.fn(),
    cancelComment: vi.fn(),
    sendReview: vi.fn(),
    discardReview: vi.fn(),
    removeComment: vi.fn(),
    retryVerification: vi.fn(),
  };
});

function renderScreen(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(SessionChangesScreen, { sessionId: 'ses-1' }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function headerProps(renderer: TestRenderer.ReactTestRenderer): ScreenHeaderProps {
  return renderer.root.findByType(ScreenHeader).props as ScreenHeaderProps;
}

describe('session changes header eyebrow', () => {
  it('reserves the line with a placeholder bar while the capture time loads', () => {
    state.data = changesData({ sessionPending: true });
    const renderer = renderScreen();
    const header = headerProps(renderer);

    expect(header.eyebrow).toBeUndefined();
    expect(header.reserveEyebrow).toBe(true);
    expect(header.eyebrowPlaceholder).toBeTruthy();
    renderer.unmount();
  });

  it('keeps the wire open while the Cloud Agent capture read can still answer', () => {
    state.data = changesData({ cloudAgentSessionId: 'ca-1', changesPending: true });
    const renderer = renderScreen();
    const header = headerProps(renderer);

    expect(header.eyebrow).toBeUndefined();
    expect(header.reserveEyebrow).toBe(true);
    expect(header.eyebrowPlaceholder).toBeTruthy();
    renderer.unmount();
  });

  it('paints the capture time once the read answers', () => {
    state.data = changesData({ cloudAgentSessionId: 'ca-1', snapshot: CAPTURE });
    const renderer = renderScreen();
    const header = headerProps(renderer);

    expect(header.eyebrow).toBe('agentChat.sessionChanges.asOf');
    expect(header.reserveEyebrow).toBe(false);
    expect(header.eyebrowPlaceholder).toBeUndefined();
    renderer.unmount();
  });

  it('does not imply a capture time when the session diff is unavailable', () => {
    state.data = changesData({
      readOnly: true,
      legacy: { isSuccess: true, data: { kind: 'unavailable' } },
    });
    const renderer = renderScreen();
    const header = headerProps(renderer);
    expect(header.eyebrow).toBeUndefined();
    expect(header.reserveEyebrow).toBe(false);
    renderer.unmount();
  });

  it('offers authorization instead of a retry for a grant that lacks the diff scope', () => {
    state.data = changesData({
      readOnly: true,
      legacy: { isError: true },
      legacyReauthorizationRequired: true,
    });
    const renderer = renderScreen();
    try {
      const body = renderer.root.findByProps({ legacyReauthorizationRequired: true });
      expect(body.props.legacyFailed).toBe(false);
      expect(typeof body.props.onReauthorize).toBe('function');
    } finally {
      renderer.unmount();
    }
  });

  it('keeps the reserved line while a read-only Web diff answers', () => {
    state.data = changesData({
      readOnly: true,
      personalDiffAvailable: false,
      legacy: { isPending: true },
    });
    const renderer = renderScreen();
    try {
      expect(headerProps(renderer).eyebrowPlaceholder).toBeTruthy();
      const body = renderer.root.findByProps({ legacyPending: true });
      expect(body.props.legacyUnavailable).toBe(false);
    } finally {
      renderer.unmount();
    }
  });

  it('keeps the reserved line when the session read fails', () => {
    state.data = changesData({ sessionError: true });
    const renderer = renderScreen();
    const header = headerProps(renderer);

    // The retry re-enters the loading state on this same line, so dropping it
    // on the failure would move the title twice. Nothing paints over the line
    // while no read is running, so the header does not pulse after the error.
    expect(header.eyebrow).toBeUndefined();
    expect(header.reserveEyebrow).toBe(true);
    expect(header.eyebrowPlaceholder).toBeUndefined();
    renderer.unmount();
  });

  it('keeps the reserved line when the Cloud Agent capture read fails', () => {
    state.data = changesData({ cloudAgentSessionId: 'ca-1', changesError: true });
    const renderer = renderScreen();
    const header = headerProps(renderer);

    expect(header.eyebrow).toBeUndefined();
    expect(header.reserveEyebrow).toBe(true);
    expect(header.eyebrowPlaceholder).toBeUndefined();
    renderer.unmount();
  });

  it('keeps the reserved line when the read-only session diff fails', () => {
    state.data = changesData({ readOnly: true, legacy: { isPending: false, isError: true } });
    const renderer = renderScreen();
    const header = headerProps(renderer);

    expect(header.eyebrow).toBeUndefined();
    expect(header.reserveEyebrow).toBe(true);
    expect(header.eyebrowPlaceholder).toBeUndefined();
    renderer.unmount();
  });

  it('reserves no eyebrow when the session settled without a capture and without a diff', () => {
    state.data = changesData({
      readOnly: true,
      legacy: { isPending: false, isError: false },
    });
    const renderer = renderScreen();
    const header = headerProps(renderer);

    // No label can arrive, so the title centres on the back control alone
    // instead of sitting above a line nothing fills.
    expect(header.eyebrow).toBeUndefined();
    expect(header.reserveEyebrow).toBe(false);
    expect(header.eyebrowPlaceholder).toBeUndefined();
    renderer.unmount();
  });
});

describe('session changes review verification wiring', () => {
  it('resets open file state when the session id changes in place', () => {
    const renderer = renderScreen();
    try {
      const body = renderer.root.findByType('SessionChangesBody');
      act(() => {
        (body.props.onOpenFile as (file: { path: string }) => void)({ path: 'src/app.ts' });
      });
      expect(headerProps(renderer).title).toBe('src/app.ts');

      act(() => {
        renderer.update(createElement(SessionChangesScreen, { sessionId: 'ses-2' }));
      });
      expect(headerProps(renderer).title).toBe('common.changes');
    } finally {
      renderer.unmount();
    }
  });

  it('derives the session scope only from session metadata', () => {
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    const props = {
      sessionId: 'ses-1',
      cloudAgentSessionId: 'workspace-fixture',
      organizationId: '00000000-0000-4000-8000-000000000001',
      readOnly: true,
    };
    act(() => {
      ref.current = TestRenderer.create(createElement(SessionChangesScreen, props as never));
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    try {
      expect(state.dataCalls.at(-1)).toEqual(['ses-1']);
    } finally {
      renderer.unmount();
    }
  });

  it('passes per-comment verification states and the retry action to the review sheet', () => {
    const retry = vi.fn();
    state.review = {
      ...state.review,
      reviewOpen: true,
      commentStatuses: new Map([['comment-1', 'unverified']]),
      retryVerification: retry,
    };
    const renderer = renderScreen();
    try {
      const sheet = renderer.root.findByProps({ visible: true });
      const props = sheet.props as {
        commentStatuses: ReadonlyMap<string, string>;
        onRetryVerification: () => void;
      };
      expect(props.commentStatuses.get('comment-1')).toBe('unverified');
      expect(typeof props.onRetryVerification).toBe('function');
      props.onRetryVerification();
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      renderer.unmount();
    }
  });
});

describe('session changes review draft persistence', () => {
  it('restores a scoped draft and wires background and unmount flushing', () => {
    const restored = reviewDraft();
    state.data = reviewData();
    draftMocks.load.value = restored;
    const renderer = renderScreen();
    try {
      expect(latestReviewInput().draft).toEqual(restored);
      expect(draftMocks.loadCalls.at(-1)).toMatchObject({
        userId: 'user-one',
        isIdentityLoading: false,
        entityKey: REVIEW_DRAFT_KEY,
      });
      expect(draftMocks.flushCalls.at(-1)).toEqual(['user-one', REVIEW_DRAFT_KEY, true]);
      expect(draftMocks.save).not.toHaveBeenCalled();
      expect(draftMocks.clear).not.toHaveBeenCalled();
    } finally {
      renderer.unmount();
    }
  });

  it('saves non-empty draft edits under the account and workspace key', () => {
    state.data = reviewData();
    const renderer = renderScreen();
    try {
      const next = reviewDraft({ id: 'next-comment', text: 'save this review' });
      act(() => {
        latestReviewInput().setDraft(next);
      });
      expect(draftMocks.save).toHaveBeenCalledWith('user-one', REVIEW_DRAFT_KEY, next);
      expect(draftMocks.clear).not.toHaveBeenCalled();
    } finally {
      renderer.unmount();
    }
  });

  it('clears the stored draft after sending, discarding, or removing the last comment', () => {
    const restored = reviewDraft();
    state.data = reviewData();
    draftMocks.load.value = restored;
    const renderer = renderScreen();
    try {
      expect(latestReviewInput().draft).toEqual(restored);
      act(() => {
        latestReviewInput().setDraft(removeSessionChangesComment(restored, 'comment-one'));
      });
      expect(draftMocks.clear).toHaveBeenCalledWith('user-one', REVIEW_DRAFT_KEY);
      draftMocks.clear.mockClear();
      act(() => {
        latestReviewInput().setDraft(EMPTY_SESSION_CHANGES_DRAFT);
      });
      expect(draftMocks.clear).toHaveBeenCalledWith('user-one', REVIEW_DRAFT_KEY);
    } finally {
      renderer.unmount();
    }
  });

  it('keys drafts per organization and ignores stored drafts from another scope', () => {
    state.data = reviewData({ organizationId: 'org-one' });
    const scoped = reviewDraft({ organizationId: 'org-one' });
    draftMocks.load.value = scoped;
    const scopedRenderer = renderScreen();
    try {
      expect(latestReviewInput().draft).toEqual(scoped);
      expect(draftMocks.loadCalls.at(-1)).toMatchObject({
        entityKey: REVIEW_ORG_DRAFT_KEY,
      });
    } finally {
      scopedRenderer.unmount();
    }

    state.reviewCalls.length = 0;
    state.data = reviewData({ organizationId: 'org-one' });
    draftMocks.load.value = reviewDraft();
    const crossScopeRenderer = renderScreen();
    try {
      expect(latestReviewInput().draft).toEqual(EMPTY_SESSION_CHANGES_DRAFT);
    } finally {
      crossScopeRenderer.unmount();
    }
  });

  it('keeps writes made before a stored draft load settles', () => {
    const stored = reviewDraft({ id: 'stored-comment', text: 'stored review' });
    const local = reviewDraft({ id: 'local-comment', text: 'local edit' });
    state.data = reviewData();
    draftMocks.load.settled = false;
    draftMocks.load.value = stored;
    const renderer = renderScreen();
    try {
      act(() => {
        latestReviewInput().setDraft(local);
      });
      expect(draftMocks.save).toHaveBeenCalledWith('user-one', REVIEW_DRAFT_KEY, local);
      draftMocks.load.settled = true;
      act(() => {
        renderer.update(createElement(SessionChangesScreen, { sessionId: 'ses-1' }));
      });
      expect(latestReviewInput().draft).toEqual(local);
    } finally {
      renderer.unmount();
    }
  });

  it('keys drafts per Cloud Agent session even when sessions share a worktree', () => {
    state.data = reviewData();
    draftMocks.load.value = reviewDraft();
    const renderer = renderScreen();
    try {
      expect(draftMocks.loadCalls.at(-1)).toMatchObject({ entityKey: REVIEW_DRAFT_KEY });
      expect(latestReviewInput().draft).toEqual(reviewDraft());

      state.data = reviewData({ cloudAgentSessionId: REVIEW_SESSION_TWO });
      draftMocks.load.value = reviewDraft({ cloudAgentSessionId: REVIEW_SESSION_TWO });
      act(() => {
        renderer.update(createElement(SessionChangesScreen, { sessionId: 'ses-1' }));
      });
      expect(draftMocks.loadCalls.at(-1)).toMatchObject({
        entityKey: REVIEW_SESSION_TWO_DRAFT_KEY,
      });
      expect(latestReviewInput().draft).toEqual(
        reviewDraft({ cloudAgentSessionId: REVIEW_SESSION_TWO })
      );
    } finally {
      renderer.unmount();
    }

    // A draft saved for the sibling session is rejected by the new session's
    // scope guard even though both share the worktree.
    state.reviewCalls.length = 0;
    draftMocks.load.value = reviewDraft();
    const crossSessionRenderer = renderScreen();
    try {
      expect(latestReviewInput().draft).toEqual(EMPTY_SESSION_CHANGES_DRAFT);
    } finally {
      crossSessionRenderer.unmount();
    }
  });

  it('retries a failed draft clear and replaces the stored review when removal keeps failing', async () => {
    state.data = reviewData();
    const renderer = renderScreen();
    try {
      draftMocks.clear.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await act(async () => {
        latestReviewInput().setDraft(EMPTY_SESSION_CHANGES_DRAFT);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(draftMocks.clear).toHaveBeenCalledTimes(2);
      expect(draftMocks.clear).toHaveBeenLastCalledWith('user-one', REVIEW_DRAFT_KEY);
      expect(draftMocks.save).not.toHaveBeenCalled();

      draftMocks.clear.mockClear();
      draftMocks.save.mockClear();
      draftMocks.clear.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      await act(async () => {
        latestReviewInput().setDraft(EMPTY_SESSION_CHANGES_DRAFT);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(draftMocks.clear).toHaveBeenCalledTimes(2);
      expect(draftMocks.save).toHaveBeenCalledWith(
        'user-one',
        REVIEW_DRAFT_KEY,
        EMPTY_SESSION_CHANGES_DRAFT
      );
    } finally {
      renderer.unmount();
    }
  });

  it('resets the visible draft when the identity changes to a key with no stored draft', () => {
    state.data = reviewData();
    draftMocks.load.value = reviewDraft();
    const renderer = renderScreen();
    try {
      expect(latestReviewInput().draft).toEqual(reviewDraft());

      state.data = reviewData({ cloudAgentSessionId: REVIEW_SESSION_TWO });
      draftMocks.load.value = null;
      act(() => {
        renderer.update(createElement(SessionChangesScreen, { sessionId: 'ses-1' }));
      });
      expect(latestReviewInput().draft).toEqual(EMPTY_SESSION_CHANGES_DRAFT);
    } finally {
      renderer.unmount();
    }
  });

  it('restores an identical identity local edit instead of showing another identity draft', () => {
    const local = reviewDraft({ id: 'local-a', text: 'local edit in session A' });
    const sibling = reviewDraft({
      id: 'sibling-b',
      text: 'stored draft in session B',
      cloudAgentSessionId: REVIEW_SESSION_TWO,
    });
    state.data = reviewData();
    const renderer = renderScreen();
    try {
      act(() => {
        latestReviewInput().setDraft(local);
      });

      state.data = reviewData({ cloudAgentSessionId: REVIEW_SESSION_TWO });
      draftMocks.load.value = sibling;
      act(() => {
        renderer.update(createElement(SessionChangesScreen, { sessionId: 'ses-1' }));
      });
      expect(latestReviewInput().draft).toEqual(sibling);

      state.data = reviewData();
      draftMocks.load.value = null;
      act(() => {
        renderer.update(createElement(SessionChangesScreen, { sessionId: 'ses-1' }));
      });
      expect(latestReviewInput().draft).toEqual(local);
    } finally {
      renderer.unmount();
    }
  });
});

function renderedBannerText(
  root: TestRenderer.ReactTestInstance,
  testID: string
): TestRenderer.ReactTestInstance {
  const text = root.find(node => (node.type as string) === 'Text' && node.props.testID === testID);
  return text;
}

describe('session changes async banner announcements', () => {
  it('Android: exposes review-sent and comment-error banners as polite live regions', () => {
    platformMock.OS = 'android';
    state.review = {
      ...state.review,
      sent: true,
      commentError: 'Could not save comment',
    };
    const renderer = renderScreen();
    try {
      const sentBanner = renderedBannerText(renderer.root, 'session-changes-review-sent');
      expect(sentBanner.props.accessibilityLiveRegion).toBe('polite');
      expect(sentBanner.props.children).toBe('agentChat.sessionChanges.reviewSent');

      const errorBanner = renderedBannerText(renderer.root, 'session-changes-comment-error');
      expect(errorBanner.props.accessibilityLiveRegion).toBe('polite');
      expect(errorBanner.props.children).toBe('Could not save comment');

      expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();
    } finally {
      renderer.unmount();
    }
  });

  it('iOS: announces review-sent and comment-error banners imperatively', () => {
    platformMock.OS = 'ios';
    state.review = {
      ...state.review,
      sent: true,
      commentError: 'Could not save comment',
    };
    const renderer = renderScreen();
    try {
      expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(2);
      expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledWith(
        'agentChat.sessionChanges.reviewSent'
      );
      expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledWith(
        'Could not save comment'
      );

      const sentBanner = renderedBannerText(renderer.root, 'session-changes-review-sent');
      expect(sentBanner.props.accessibilityLiveRegion).toBeUndefined();
      const errorBanner = renderedBannerText(renderer.root, 'session-changes-comment-error');
      expect(errorBanner.props.accessibilityLiveRegion).toBeUndefined();
    } finally {
      renderer.unmount();
    }
  });
});
