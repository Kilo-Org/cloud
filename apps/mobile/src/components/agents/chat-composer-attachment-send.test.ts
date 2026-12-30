/* eslint-disable max-lines -- the attachment send-admission suite shares one owned test file with the attachment-only send contract */
/* eslint-disable new-cap -- ChatComposer is called as a plain function, matching repo test convention */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake hooks and handlers settle without await because they resolve immediately */
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { usePreventRemove } from 'expo-router';
import { type ChatComposer } from './chat-composer';

// The attachment-only send contract: a ready (`uploaded`) attachment with an
// empty draft must enable send and deliver `prompt: ''` plus the wire payload.
// Unlike chat-composer.test.ts, this suite uses the real
// `resolveChatComposerControlState` so `canSend` follows text and ready
// attachments, and mocks `useAgentAttachmentUpload` with a controllable return.

const onSendMock = vi.fn(
  async (_prompt: string, _options?: { onOptimisticSend?: () => void }) => undefined
);

// ── React hooks (real useEffect needs rendering context, so mock all hooks) ──
// `useRef` hands out slots in call order and keeps them across calls of the
// same instance, so a test can call the component twice to simulate a
// re-render (`rerender`) with the refs — the composer's live text and its
// applied-draft flag — intact, and start a fresh instance with `mount`.
const refSlots = vi.hoisted(() => ({ slots: [] as { current: unknown }[], cursor: 0 }));

// Controllable upload state. The mock factory reads these at call time, so a
// test mutates them before mounting to drive the ready vs empty cases.
const uploadState = vi.hoisted(() => ({
  attachments: [] as {
    status?: string;
    remoteFilename?: string;
    remoteKey?: string;
    metadataStripFailed?: boolean;
  }[],
  uploadPending: (() => ({ ok: false })) as () => unknown,
  isUploading: false,
}));

const toastErrorMock = vi.hoisted(() => vi.fn());
const toastWarningMock = vi.hoisted(() => vi.fn());

// Spies for the unclaimed-attachment leave: the composer dispatches the
// prevented navigation action and releases the uploads only after the in-app
// confirm runs its `onConfirm`.
const leaveMock = vi.hoisted(() => ({
  dispatch: vi.fn(),
  releaseUnclaimedUploads: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useCallback: vi.fn(<T extends (...args: never[]) => unknown>(fn: T) => fn),
    useEffect: vi.fn((fn: React.EffectCallback) => {
      fn();
    }),
    // The composer publishes its input growth from a layout effect, which must
    // run before the frame is painted; the mock runs it like `useEffect`.
    useLayoutEffect: vi.fn((fn: React.EffectCallback) => {
      fn();
    }),
    useMemo: vi.fn(<T>(factory: () => T) => factory()),
    useRef: vi.fn(<T>(initial: T) => {
      const index = refSlots.cursor;
      refSlots.cursor += 1;
      refSlots.slots[index] ??= { current: initial };
      return refSlots.slots[index] as React.RefObject<T>;
    }),
    useState: vi.fn(<T>(initial: T) => [initial, vi.fn() as () => void] as [T, (value: T) => void]),
    useImperativeHandle: vi.fn(),
  };
});

// ── react-native and native bridges ────────────────────────────────────────
vi.mock('@rn-primitives/slot', () => ({ Text: 'SlotText' }));

// The composer reads the live system font scale; this suite calls it as a
// plain function, so the provider's React context cannot answer a hook.
vi.mock('@/lib/font-scale/system-font-scale-context', () => ({
  useSystemFontScale: () => null,
  useLiveFontScale: () => 1,
}));

vi.mock('@/lib/app-unlock-status-context', () => ({
  useAppUnlocked: () => true,
}));

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  AppState: {
    addEventListener: () => ({ remove: vi.fn() }),
  },
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  Text: 'Text',
  useWindowDimensions: () => ({ fontScale: 1, height: 800, scale: 1, width: 400 }),
  View: 'View',
}));

vi.mock('react-native-gesture-handler', () => ({
  Gesture: {
    Pan: () => ({
      runOnJS: () => ({
        activeOffsetY: () => ({
          failOffsetX: () => ({
            enabled: () => ({
              onStart: () => ({}),
            }),
          }),
        }),
      }),
    }),
  },
  GestureDetector: () => null,
}));

vi.mock('expo-router', () => ({
  usePreventRemove: vi.fn(),
}));

vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: () => null,
}));

vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: vi.fn(() => ({})) },
  FadeOut: { duration: vi.fn(() => ({})) },
  useSharedValue: <T>(value: T) => ({ value }),
  useAnimatedStyle: (style: () => unknown) => style(),
}));
vi.mock('@/lib/a11y/motion', () => ({
  selectReducedMotionEntrance: <T>(_reduced: boolean, entrance: T) => entrance,
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));

// The composer reads the keyboard from the provider, not from a listener of its own.
vi.mock('react-native-keyboard-controller', () => ({
  useKeyboardState: <T>(selector: (state: { height: number }) => T) => selector({ height: 0 }),
  useReanimatedKeyboardAnimation: () => ({ progress: { value: 0 }, height: { value: 0 } }),
}));

vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
}));

vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: vi.fn() }),
}));

vi.mock('sonner-native', () => ({
  toast: { error: toastErrorMock, warning: toastWarningMock },
}));

// ── sub-components (presentation only; the composer logic is under test) ───
vi.mock('@/components/agents/attachment-preview-strip', () => ({
  AttachmentPreviewStrip: () => null,
}));

vi.mock('@/components/agents/attachment-paste-hint', () => ({
  AttachmentPasteHint: () => null,
}));

vi.mock('@/components/agents/chat-toolbar', () => ({
  ChatToolbar: () => null,
}));

vi.mock('@/components/agents/slash-command-suggestions', () => ({
  SlashCommandSuggestions: () => null,
}));

vi.mock('@/components/agents/suggestion-card', () => ({
  SuggestionCard: () => null,
}));

// Marked so the test can locate the input-row element in the returned tree
// (plain function calls build element objects; child components are not
// invoked without a renderer).
const MockInputRow = () => null;
(MockInputRow as { __testMarker?: boolean }).__testMarker = true;

vi.mock('@/components/agents/chat-composer-input-row', () => ({
  ChatComposerInputRow: MockInputRow,
}));

vi.mock('@/components/agents/attachment-picker', () => ({
  pickAgentAttachments: vi.fn(),
}));

vi.mock('@/components/agents/remote-session-exit-alert', () => {
  const confirmExit = vi.fn(async () => true);
  return {
    useRemoteSessionExitConfirmation: () => ({ confirmExit, exitDialog: null }),
  };
});

// The composer reaches this hook; the suite calls the component as a plain
// function, so every hook on its path is stubbed.
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: leaveMock.confirm, dialog: null }),
}));

vi.mock('@/components/agents/use-text-height', () => ({
  useTextHeight: () => ({
    height: 88,
    maxHeight: 124,
    measureElement: null,
    reset: vi.fn(),
    setNativeContentHeight: vi.fn(),
    setText: vi.fn(),
  }),
}));

// NOTE: `resolveChatComposerControlState` is intentionally NOT mocked here so
// `canSend` follows text and ready attachments through the real helper.

vi.mock('@/components/ui/blur-bar', () => ({
  BlurBar: () => null,
}));

// ── hooks and libs ─────────────────────────────────────────────────────────
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#000',
    mutedForeground: '#666',
    primaryForeground: '#fff',
  }),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'u1' }),
}));

vi.mock('@/lib/hooks/use-return-sends-message-preference', () => ({
  useReturnSendsMessagePreference: () => ({
    returnSendsMessage: false,
    hasLoaded: true,
    setReturnSendsMessage: vi.fn(),
  }),
}));

vi.mock('@/lib/agent-attachments/use-agent-attachment-upload', () => ({
  useAgentAttachmentUpload: () => ({
    attachments: uploadState.attachments,
    addCandidates: vi.fn(async () => undefined),
    removeAttachment: vi.fn(() => undefined),
    retryAttachment: vi.fn(() => undefined),
    reset: vi.fn(() => undefined),
    releaseUnclaimedUploads: leaveMock.releaseUnclaimedUploads,
    commitSent: vi.fn(() => undefined),
    clearOptimistic: vi.fn(() => undefined),
    isUploading: uploadState.isUploading,
    hasFailedAttachments: uploadState.attachments.some(attachment => attachment.status === 'error'),
    hasUnclaimedAttachments: uploadState.attachments.some(
      attachment => attachment.remoteKey !== undefined
    ),
    uploadPending: uploadState.uploadPending,
  }),
}));

vi.mock('@/lib/agent-attachments/use-android-pending-picker-recovery', () => ({
  useAndroidPendingPickerRecovery: () => undefined,
}));

vi.mock('@/lib/agent-attachments/use-clipboard-image-hint', () => ({
  useClipboardImageHint: () => ({
    visible: false,
    refresh: vi.fn(),
    paste: vi.fn(),
  }),
}));

vi.mock('@/lib/agent-attachments/use-clipboard-paste', () => ({
  useClipboardPaste: () => ({
    visible: false,
    refresh: vi.fn(),
    paste: vi.fn(),
  }),
}));

vi.mock('@/lib/agent-attachments/validate', () => ({
  describeClassificationFailure: vi.fn(),
}));

const clearDraftMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('@/lib/persist/drafts', () => ({
  saveDraft: vi.fn(),
  flushDraft: vi.fn(async () => undefined),
  clearDraft: clearDraftMock,
}));

vi.mock('@/lib/share-prefill', () => ({
  useSharePrefill: () => ({ failed: false, retry: () => undefined, dismiss: () => undefined }),
}));

vi.mock('@/lib/voice-input/use-voice-input', () => ({
  useVoiceInput: () => ({
    available: false,
    isActive: false,
    settleBeforeSubmit: vi.fn(async () => true),
    status: 'idle',
    toggle: vi.fn(),
  }),
}));

vi.mock('@/lib/voice-input/voice-input-draft', () => ({
  applyVoiceDraftToInput: vi.fn(),
}));

type ComposerProps = Parameters<typeof ChatComposer>[0];

function makeProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    onSend: onSendMock,
    onSendCommand: vi.fn(async () => true),
    onCreateSession: vi.fn(async () => true),
    onRestartSession: vi.fn(async () => true),
    onExitSession: vi.fn(async () => undefined),
    onStop: vi.fn(async () => undefined),
    model: 'anthropic/claude-sonnet-4',
    variant: 'medium',
    modelOptions: [],
    onModelSelect: vi.fn(() => undefined),
    ...overrides,
  };
}

type Node = { props?: unknown } | null | undefined | string | number | boolean;

function findInputRowProps(node: Node): Record<string, unknown> | null {
  if (node === null || typeof node !== 'object') {
    return null;
  }
  const type = (node as { type?: unknown }).type;
  if (typeof type === 'function' && (type as { __testMarker?: boolean }).__testMarker === true) {
    return (node as { props?: Record<string, unknown> }).props ?? {};
  }
  const children = (node as { props?: { children?: unknown } }).props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findInputRowProps(child as Node);
    if (found) {
      return found;
    }
  }
  return null;
}

function requireInputRowOnSubmit(render: React.ReactElement): () => void {
  const rowProps = findInputRowProps(render);
  const onSubmit = rowProps?.onSubmit as (() => void) | undefined;
  if (onSubmit === undefined) {
    throw new Error('ChatComposerInputRow element did not carry an onSubmit handler');
  }
  return onSubmit;
}

async function mount(props: ComposerProps): Promise<React.ReactElement> {
  refSlots.slots.length = 0;
  return rerender(props);
}

async function rerender(props: ComposerProps): Promise<React.ReactElement> {
  refSlots.cursor = 0;
  const { ChatComposer } = await import('./chat-composer');
  // The memoized export is not callable; invoke its underlying component the
  // way the plain-function hook harness expects.
  const Component = (
    ChatComposer as unknown as { type: (props: ComposerProps) => React.ReactElement }
  ).type;
  return Component(props);
}

async function settle(): Promise<void> {
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  refSlots.slots.length = 0;
  refSlots.cursor = 0;
  uploadState.attachments = [];
  uploadState.uploadPending = () => ({ ok: false });
  uploadState.isUploading = false;
});

describe('ChatComposer attachment-only send', () => {
  it('sends an empty draft with a ready attachment, passing the returned payload', async () => {
    uploadState.attachments = [{ status: 'uploaded', remoteFilename: 'file.png' }];
    uploadState.uploadPending = () => ({
      ok: true,
      wire: { path: 'path-1', files: ['file.png'] },
      submission: undefined,
    });

    const render = await mount(makeProps({ draftKey: 'agent-composer:sess-1' }));

    requireInputRowOnSubmit(render)();
    await settle();

    expect(onSendMock).toHaveBeenCalledTimes(1);
    expect(onSendMock).toHaveBeenCalledWith('', {
      attachments: { path: 'path-1', files: ['file.png'] },
      submission: undefined,
      onOptimisticSend: expect.any(Function),
    });
  });

  it('treats an invisible draft with a ready attachment as the empty prompt and clears it', async () => {
    uploadState.attachments = [{ status: 'uploaded', remoteFilename: 'file.png' }];
    uploadState.uploadPending = () => ({
      ok: true,
      wire: { path: 'path-1', files: ['file.png'] },
      submission: undefined,
    });

    const render = await mount(makeProps({ draftKey: 'agent-composer:sess-1' }));
    // The live draft holds nothing a reader can see, which is what the composer
    // sends as an empty prompt; the clear-after-send guard has to agree with
    // that, or the invisible characters would survive the send.
    const textRefSlot = refSlots.slots[0];
    if (textRefSlot === undefined) {
      throw new Error('ChatComposer did not create its live text ref');
    }
    textRefSlot.current = '\u200B\u200B';

    requireInputRowOnSubmit(render)();
    await settle();

    expect(onSendMock).toHaveBeenCalledTimes(1);
    const [prompt, options] = onSendMock.mock.calls[0] ?? [];
    expect(prompt).toBe('');
    options?.onOptimisticSend?.();

    expect(clearDraftMock).toHaveBeenCalledWith('u1', 'agent-composer:sess-1');
  });

  it('does not send an empty draft with no attachments', async () => {
    const render = await mount(makeProps({ draftKey: 'agent-composer:sess-1' }));

    requireInputRowOnSubmit(render)();
    await settle();

    expect(onSendMock).not.toHaveBeenCalled();
  });

  it('blocks send when a chip failed metadata stripping (terminal)', async () => {
    uploadState.attachments = [{ status: 'error', metadataStripFailed: true }];

    const render = await mount(makeProps({ draftKey: 'agent-composer:sess-1' }));

    requireInputRowOnSubmit(render)();
    await settle();

    // A strip-fail chip is a terminal error: the send is blocked with the
    // remove-or-retry copy, and onSend never fires.
    expect(toastErrorMock).toHaveBeenCalledWith('Remove the attachments that failed to upload.');
    expect(onSendMock).not.toHaveBeenCalled();
  });

  it('blocks send when a chip failed a retryable upload (non-terminal)', async () => {
    uploadState.attachments = [{ status: 'error' }];

    const render = await mount(makeProps({ draftKey: 'agent-composer:sess-1' }));

    requireInputRowOnSubmit(render)();
    await settle();

    // A retryable error chip also blocks send until it is retried or removed.
    expect(toastErrorMock).toHaveBeenCalledWith('Remove the attachments that failed to upload.');
    expect(onSendMock).not.toHaveBeenCalled();
  });

  it('toasts when a send is blocked by an in-flight upload', async () => {
    uploadState.attachments = [{ status: 'uploading' }];
    uploadState.isUploading = true;
    uploadState.uploadPending = () => ({ ok: false });

    const render = await mount(makeProps({ draftKey: 'agent-composer:sess-1' }));

    requireInputRowOnSubmit(render)();
    await settle();

    expect(onSendMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledWith('Wait for attachments to finish uploading.');
  });

  it('hands the images of a local delivery to onSend', async () => {
    uploadState.attachments = [{ status: 'pending' }];
    uploadState.uploadPending = () => ({
      ok: true,
      wire: undefined,
      submission: undefined,
      images: [{ media: 'image/jpeg', data: 'AAAA' }],
    });

    const render = await mount(makeProps({ attachmentDelivery: 'local' }));

    requireInputRowOnSubmit(render)();
    await settle();

    expect(onSendMock).toHaveBeenCalledWith('', {
      attachments: undefined,
      submission: undefined,
      images: [{ media: 'image/jpeg', data: 'AAAA' }],
      onOptimisticSend: expect.any(Function),
    });
  });

  it('refuses local images once the model changed to one that reads none', async () => {
    uploadState.attachments = [{ status: 'pending' }];

    const render = await mount(
      makeProps({ attachmentDelivery: 'local', attachmentsEnabled: false })
    );

    requireInputRowOnSubmit(render)();
    await settle();

    expect(onSendMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledWith(
      'This model does not read images. Remove the images or choose another model.'
    );
  });
});

describe('ChatComposer unclaimed-attachment leave', () => {
  it('routes the leave through the in-app discard confirm', async () => {
    uploadState.attachments = [{ status: 'uploaded', remoteFilename: 'file.png', remoteKey: 'k1' }];

    await mount(makeProps({ draftKey: 'agent-composer:sess-1' }));

    const guard = vi.mocked(usePreventRemove).mock.calls.at(-1);
    expect(guard?.[0]).toBe(true);
    const action = { type: 'GO_BACK' };
    const runGuard = guard?.[1];
    if (!runGuard) {
      throw new Error('composer did not register its leave guard');
    }
    runGuard({
      data: { action },
      repeat: () => {
        leaveMock.dispatch(action);
      },
    });

    expect(leaveMock.confirm).toHaveBeenCalledWith({
      title: 'Discard attachments?',
      message: 'Unclaimed uploads will be deleted.',
      confirmLabel: 'Discard',
      cancelLabel: 'Keep editing',
      onConfirm: expect.any(Function),
    });
    // The leave stays prevented until the user discards.
    expect(leaveMock.releaseUnclaimedUploads).not.toHaveBeenCalled();
    expect(leaveMock.dispatch).not.toHaveBeenCalled();

    const request = leaveMock.confirm.mock.calls.at(-1)?.[0] as { onConfirm: () => void };
    request.onConfirm();

    expect(leaveMock.releaseUnclaimedUploads).toHaveBeenCalledTimes(1);
    expect(leaveMock.dispatch).toHaveBeenCalledWith(action);
  });
});
