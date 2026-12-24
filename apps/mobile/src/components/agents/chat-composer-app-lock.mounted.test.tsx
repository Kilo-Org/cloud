/* eslint-disable max-lines -- the mocked native surface needs one mock block per bridge */
/* eslint-disable require-await, @typescript-eslint/require-await -- mock factories settle without await, matching chat-composer.test.ts */
import * as React from 'react';
import { createElement, createRef } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatComposer, type ChatComposerControl } from './chat-composer';

type UnlockStatus = 'preference-loading' | 'locked' | 'unlocked';

const unlock = vi.hoisted(() => ({ status: 'unlocked' as UnlockStatus }));
const inputSpies = vi.hoisted(() => ({
  blur: vi.fn(),
  focus: vi.fn(),
  setNativeProps: vi.fn(),
}));
const appState = vi.hoisted(() => {
  const state = { listener: null as ((next: string) => void) | null };
  return {
    state,
    addEventListener: (_event: string, listener: (next: string) => void) => {
      state.listener = listener;
      return {
        remove: () => {
          if (state.listener === listener) {
            state.listener = null;
          }
        },
      };
    },
  };
});

vi.mock('@/lib/app-unlock-context', () => ({
  useAppUnlock: () => ({ status: unlock.status }),
}));

// ── native bridges ───────────────────────────────────────────────────────────
vi.mock('react-native', async () => {
  const ReactModule = await import('react');
  const MockTextInput = ReactModule.forwardRef<unknown, Record<string, unknown>>(
    function MockTextInput(props, ref) {
      ReactModule.useImperativeHandle(ref, () => inputSpies);
      return ReactModule.createElement('TextInput', props);
    }
  );
  return {
    AccessibilityInfo: {
      addEventListener: vi.fn(() => ({ remove: vi.fn() })),
      announceForAccessibility: vi.fn(),
      isReduceTransparencyEnabled: vi.fn(async () => false),
    },
    Alert: { alert: vi.fn() },
    AppState: { addEventListener: appState.addEventListener },
    I18nManager: { isRTL: false },
    Keyboard: { dismiss: vi.fn() },
    Platform: { OS: 'ios' },
    Pressable: 'Pressable',
    Text: 'Text',
    TextInput: MockTextInput,
    View: 'View',
    useWindowDimensions: () => ({ fontScale: 1, height: 800, scale: 1, width: 400 }),
  };
});

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));

vi.mock('react-native-keyboard-controller', () => ({
  useKeyboardState: <T,>(selector: (state: { height: number }) => T) => selector({ height: 0 }),
  useReanimatedKeyboardAnimation: () => ({ progress: { value: 0 }, height: { value: 0 } }),
}));

vi.mock('react-native-gesture-handler', () => ({
  Gesture: {
    Pan: () => {
      const builder = {
        runOnJS: () => builder,
        activeOffsetY: () => builder,
        failOffsetX: () => builder,
        enabled: () => builder,
        onStart: () => builder,
      };
      return builder;
    },
  },
  GestureDetector: ({ children }: { children: React.ReactElement }) => children,
}));

vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: vi.fn(() => ({})) },
  FadeOut: { duration: vi.fn(() => ({})) },
  useSharedValue: <T,>(value: T) => ({ value }),
  useAnimatedStyle: (style: () => unknown) => style(),
}));

vi.mock('@/lib/a11y/motion', () => ({
  selectReducedMotionEntrance: <T,>(reduced: boolean, entrance: T) =>
    reduced ? undefined : entrance,
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
}));

vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
}));

vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: vi.fn() }),
}));

vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('expo-router', () => ({
  usePreventRemove: vi.fn(),
}));

// ── presentation children ────────────────────────────────────────────────────
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: () => null }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  ArrowUp: 'ArrowUp',
  CornerDownLeft: 'CornerDownLeft',
  Paperclip: 'Paperclip',
  Square: 'Square',
}));
vi.mock('@/components/ui/blur-bar', () => ({
  BlurBar: ({ children }: { children: React.ReactElement }) => children,
}));
vi.mock('@/components/agents/attachment-preview-strip', () => ({
  AttachmentPreviewStrip: () => null,
}));
vi.mock('@/components/agents/chat-toolbar', () => ({ ChatToolbar: () => null }));
vi.mock('@/components/agents/slash-command-suggestions', () => ({
  SlashCommandSuggestions: () => null,
}));
vi.mock('@/components/agents/suggestion-card', () => ({ SuggestionCard: () => null }));
vi.mock('@/components/agents/remote-session-exit-alert', () => {
  const confirmExit = vi.fn(async () => true);
  return {
    useRemoteSessionExitConfirmation: () => ({ confirmExit, exitDialog: null }),
  };
});
vi.mock('@/components/agents/remote-session-exit-confirmation', () => ({
  confirmRemoteSessionExit: vi.fn(async (_confirm: unknown, run: () => Promise<void>) => run()),
}));
vi.mock('@/components/agents/attachment-picker', () => ({
  pickAgentAttachments: vi.fn(async () => []),
}));
vi.mock('@/components/voice-input-control', () => ({
  VoiceInputButton: 'VoiceInputButton',
}));

// ── hooks and libs ───────────────────────────────────────────────────────────
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    accentSoftForeground: '#000',
    destructiveForeground: '#f00',
    foreground: '#000',
    mutedForeground: '#666',
    primaryForeground: '#fff',
  }),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1', isLoading: false }),
}));

vi.mock('@/lib/hooks/use-return-sends-message-preference', () => ({
  useReturnSendsMessagePreference: () => ({
    returnSendsMessage: false,
    hasLoaded: true,
    setReturnSendsMessage: vi.fn(),
  }),
}));

vi.mock('@/lib/persist/drafts', () => ({
  clearDraft: vi.fn(),
  saveDraft: vi.fn(),
}));
vi.mock('@/lib/persist/use-draft-flush', () => ({
  useDraftFlushOnBackground: vi.fn(),
}));
vi.mock('@/lib/share-prefill', () => ({
  useSharePrefill: () => ({ failed: false, retry: () => undefined, dismiss: () => undefined }),
}));

const uploadMock = vi.hoisted(() => ({
  addCandidates: vi.fn(async () => undefined),
  attachments: [] as unknown[],
  clearOptimistic: vi.fn(),
  commitSent: vi.fn(),
  hasFailedAttachments: false,
  isUploading: false,
  moveAttachment: vi.fn(),
  releaseUnclaimedUploads: vi.fn(),
  removeAttachment: vi.fn(),
  reorderAttachments: vi.fn(),
  restoreChips: vi.fn(),
  restoreFileParts: vi.fn(),
  retryAttachment: vi.fn(),
  uploadPending: vi.fn(async () => ({ ok: true as const })),
}));
vi.mock('@/lib/agent-attachments/use-agent-attachment-upload', () => ({
  useAgentAttachmentUpload: () => uploadMock,
}));
vi.mock('@/lib/agent-attachments/use-android-pending-picker-recovery', () => ({
  useAndroidPendingPickerRecovery: vi.fn(),
}));
vi.mock('@/lib/agent-attachments/use-clipboard-paste', () => ({
  clipboardPasteFailureMessage: () => 'Clipboard is empty',
  useClipboardPaste: () => ({ paste: vi.fn() }),
}));

vi.mock('@/lib/voice-input/use-voice-input', () => ({
  useVoiceInput: () => ({
    abort: vi.fn(async () => true),
    available: true,
    isActive: false,
    settleBeforeSubmit: vi.fn(async () => true),
    status: 'idle' as const,
    toggle: vi.fn(async () => undefined),
  }),
}));

// ── harness ──────────────────────────────────────────────────────────────────
function baseProps(overrides: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
  return {
    activeSessionType: null,
    attachmentsEnabled: false,
    commands: [],
    commandState: null,
    disabled: false,
    isStreaming: false,
    model: 'model-a',
    modelOptions: [],
    onCreateSession: vi.fn(async () => true),
    onExitSession: vi.fn(async () => undefined),
    onModelSelect: vi.fn(),
    onRestartSession: vi.fn(async () => true),
    onSend: vi.fn(async () => undefined),
    onSendCommand: vi.fn(async () => true),
    onStop: vi.fn(async () => undefined),
    variant: '',
    ...overrides,
  };
}

async function mountComposer(props: Parameters<typeof ChatComposer>[0]) {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    holder.current = TestRenderer.create(createElement(ChatComposer, props));
  });
  if (holder.current === undefined) {
    throw new Error('renderer was not created');
  }
  return holder.current;
}

function findTextInput(root: TestRenderer.ReactTestInstance) {
  return root.find(node => typeof node.type === 'string' && (node.type as string) === 'TextInput');
}

describe('ChatComposer behind App Lock', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    unlock.status = 'unlocked';
    appState.state.listener = null;
    uploadMock.uploadPending.mockImplementation(async () => ({ ok: true as const }));
  });

  it('blurs on mount while locked and does not focus from applyComposerText', async () => {
    unlock.status = 'locked';
    const controlRef = createRef<ChatComposerControl>();
    const renderer = await mountComposer(baseProps({ controlRef }));

    expect(inputSpies.blur).toHaveBeenCalled();
    inputSpies.focus.mockClear();

    await act(async () => {
      controlRef.current?.setText('hidden draft');
    });

    expect(inputSpies.setNativeProps).toHaveBeenCalled();
    expect(inputSpies.focus).not.toHaveBeenCalled();

    renderer.unmount();
    appState.state.listener = null;
  });

  it('does not restore focus on foreground return while locked', async () => {
    unlock.status = 'locked';
    vi.useFakeTimers();
    try {
      const renderer = await mountComposer(baseProps());
      const input = findTextInput(renderer.root);
      inputSpies.focus.mockClear();

      await act(async () => {
        (input.props.onFocus as () => void)();
        appState.state.listener?.('background');
        appState.state.listener?.('active');
        await vi.advanceTimersByTimeAsync(200);
      });

      expect(inputSpies.focus).not.toHaveBeenCalled();

      renderer.unmount();
    } finally {
      vi.useRealTimers();
      appState.state.listener = null;
    }
  });

  it('cancels a pending focus restore and blurs when the app locks', async () => {
    unlock.status = 'unlocked';
    vi.useFakeTimers();
    try {
      const props = baseProps();
      const renderer = await mountComposer(props);
      const input = findTextInput(renderer.root);

      await act(async () => {
        (input.props.onFocus as () => void)();
        appState.state.listener?.('background');
        appState.state.listener?.('active');
      });
      inputSpies.blur.mockClear();
      inputSpies.focus.mockClear();

      unlock.status = 'locked';
      await act(async () => {
        renderer.update(createElement(ChatComposer, { ...props }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });

      expect(inputSpies.blur).toHaveBeenCalled();
      expect(inputSpies.focus).not.toHaveBeenCalled();

      renderer.unmount();
    } finally {
      vi.useRealTimers();
      appState.state.listener = null;
    }
  });

  it('focuses on applyComposerText and foreground return while unlocked', async () => {
    unlock.status = 'unlocked';
    vi.useFakeTimers();
    try {
      const controlRef = createRef<ChatComposerControl>();
      const renderer = await mountComposer(baseProps({ controlRef }));
      inputSpies.focus.mockClear();

      await act(async () => {
        controlRef.current?.setText('visible draft');
      });
      expect(inputSpies.focus).toHaveBeenCalledTimes(1);

      const input = findTextInput(renderer.root);
      inputSpies.focus.mockClear();
      await act(async () => {
        (input.props.onFocus as () => void)();
        appState.state.listener?.('background');
        appState.state.listener?.('active');
        await vi.advanceTimersByTimeAsync(200);
      });

      expect(inputSpies.focus).toHaveBeenCalledTimes(1);

      renderer.unmount();
    } finally {
      vi.useRealTimers();
      appState.state.listener = null;
    }
  });
});
