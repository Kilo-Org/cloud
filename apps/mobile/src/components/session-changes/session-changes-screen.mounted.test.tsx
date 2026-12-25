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

const state = vi.hoisted(() => ({
  data: {} satisfies Record<string, unknown>,
  file: {} satisfies Record<string, unknown>,
  review: {} satisfies Record<string, unknown>,
  reviewInput: undefined as Record<string, unknown> | undefined,
  draftInput: undefined as Record<string, unknown> | undefined,
  draft: { draft: { comments: [] as { id: string }[] }, setDraft: vi.fn() },
}));

vi.mock('@/components/session-changes/use-session-changes-data', () => ({
  useSessionChangesData: () => state.data,
}));
vi.mock('@/components/session-changes/use-session-changes-file', () => ({
  useSessionChangesFile: () => state.file,
}));
vi.mock('@/components/session-changes/use-session-changes-review', () => ({
  useSessionChangesReview: (input: Record<string, unknown>) => {
    state.reviewInput = input;
    return state.review;
  },
}));
vi.mock('@/components/session-changes/use-session-changes-review-draft', () => ({
  useSessionChangesReviewDraft: (input: Record<string, unknown>) => {
    state.draftInput = input;
    return state.draft;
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
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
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
    cloudSession: undefined,
    organizationId: undefined,
    changesKey: [],
  };
}

beforeEach(() => {
  state.data = changesData({});
  state.reviewInput = undefined;
  state.draftInput = undefined;
  state.draft = { draft: { comments: [] }, setDraft: vi.fn() };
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

describe('session changes review draft wiring', () => {
  it('hydrates the draft for the session account, organization and workspace', () => {
    state.data = {
      ...changesData({ cloudAgentSessionId: 'ca-1' }),
      organizationId: 'org-1',
      cloudSession: { userId: 'user-1', worktreeId: 'worktree-1' },
    };
    const renderer = renderScreen();
    try {
      expect(state.draftInput).toEqual({
        userId: 'user-1',
        organizationId: 'org-1',
        cloudAgentSessionId: 'ca-1',
        worktreeId: 'worktree-1',
      });
    } finally {
      renderer.unmount();
    }
  });

  it('passes the hydrated draft and its setter to the review hook', () => {
    const setDraft = vi.fn();
    const draft = { comments: [{ id: 'comment-1' }] };
    state.data = {
      ...changesData({ cloudAgentSessionId: 'ca-1' }),
      cloudSession: { userId: 'user-1', worktreeId: 'worktree-1' },
    };
    state.draft = { draft, setDraft };
    const renderer = renderScreen();
    try {
      expect(state.reviewInput?.draft).toEqual(draft);
      expect(state.reviewInput?.setDraft).toBe(setDraft);
    } finally {
      renderer.unmount();
    }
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
