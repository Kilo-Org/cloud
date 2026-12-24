import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { i18n } from '@/i18n';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';

import { NewSessionPrompt } from '@/components/agents/new-session-prompt';

type UnlockStatus = 'preference-loading' | 'locked' | 'unlocked';

const unlock = vi.hoisted(() => ({ status: 'unlocked' as UnlockStatus }));
const promptInput = vi.hoisted(() => ({ blur: vi.fn(), focus: vi.fn() }));

vi.mock('@/lib/app-unlock-context', () => ({
  useAppUnlock: () => ({ status: unlock.status }),
}));

vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));

vi.mock('react-native', async () => {
  const React = await import('react');
  const MockTextInput = React.forwardRef<unknown, Record<string, unknown>>(
    function MockTextInput(props, ref) {
      React.useImperativeHandle(ref, () => promptInput);
      return React.createElement('TextInput', props);
    }
  );
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    I18nManager: { isRTL: false },
    InputAccessoryView: 'InputAccessoryView',
    Keyboard: { dismiss: vi.fn() },
    Platform: { OS: 'android' },
    Pressable: 'Pressable',
    Text: 'Text',
    TextInput: MockTextInput,
    View: 'View',
    useWindowDimensions: () => ({ fontScale: 1, height: 891, scale: 2.625, width: 411 }),
  };
});

vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  createAnimatedComponent: (component: unknown) => component,
  FadeIn: { duration: vi.fn() },
  FadeOut: { duration: vi.fn() },
  useAnimatedStyle: (factory: () => object) => factory(),
  useSharedValue: <T,>(value: T) => ({ value }),
}));

vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/icons', () => ({
  ClipboardPaste: () => null,
  CornerDownLeft: () => null,
  Paperclip: () => null,
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/voice-input-control', () => ({
  VoiceInputButton: () => null,
  VoiceInputStatus: () => null,
}));
vi.mock('@/components/agents/attachment-preview-strip', () => ({
  AttachmentPreviewStrip: 'AttachmentPreviewStrip',
}));
vi.mock('@/components/agents/chat-toolbar', () => ({ ChatToolbar: 'ChatToolbar' }));
vi.mock('@/components/agents/new-session-prompt-controls', () => ({
  NewSessionPromptControls: 'NewSessionPromptControls',
}));
vi.mock('@/components/agents/new-session-prompt-clone', () => ({
  NewSessionPromptClone: 'NewSessionPromptClone',
}));
vi.mock('@/components/agents/share-prefill-failure', () => ({
  SharePrefillFailure: 'SharePrefillFailure',
}));

vi.mock('sonner-native', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    card: '#ffffff',
    foreground: '#000000',
    mutedForeground: '#666666',
    primaryForeground: '#ffffff',
  }),
}));

vi.mock('@/lib/hooks/use-return-sends-message-preference', () => ({
  useReturnSendsMessagePreference: () => ({
    hasLoaded: true,
    returnSendsMessage: false,
    setReturnSendsMessage: vi.fn(),
  }),
}));

vi.mock('@/lib/share-prefill', () => ({
  useSharePrefill: () => ({ dismiss: vi.fn(), failed: false, retry: vi.fn() }),
}));

vi.mock('@/lib/voice-input/use-voice-input', () => ({
  useVoiceInput: () => ({
    abort: vi.fn(),
    available: false,
    isActive: false,
    settleBeforeSubmit: vi.fn(),
    status: 'idle',
    toggle: vi.fn(),
  }),
}));

vi.mock('@/lib/voice-input/voice-input-draft', () => ({
  applyVoiceDraftAtSelection: vi.fn(),
}));

vi.mock('@/lib/agent-attachments/use-clipboard-paste', () => ({
  clipboardPasteFailureMessage: () => '',
  useClipboardPaste: () => ({ paste: vi.fn(), refresh: vi.fn(), visible: false }),
}));

type PromptProps = Parameters<typeof NewSessionPrompt>[0];

function noop() {
  return undefined;
}

function makeProps(overrides: Partial<PromptProps> = {}): PromptProps {
  return {
    attachmentMax: 5,
    attachments: [],
    isCreating: false,
    isLoadingModels: false,
    isModelsError: false,
    mode: 'code',
    model: 'anthropic/claude-sonnet-4',
    modelOptions: [],
    onChangeText: noop,
    onAddAttachment: noop,
    onModeChange: noop,
    onModelSelect: noop,
    onMoveAttachment: noop,
    onPrefillAttachments: () => Promise.resolve(),
    onRefetchModels: noop,
    onRemoveAttachment: noop,
    onReorderAttachments: noop,
    onRetryAttachment: noop,
    variant: 'medium',
    voiceInputSettlerRef: { current: null },
    ...overrides,
  };
}

function findPromptInput(renderer: ReactTestRenderer) {
  return renderer.root.find(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'TextInput' &&
      node.props.maxLength === CLOUD_AGENT_PROMPT_MAX_LENGTH
  );
}

async function mountPrompt(overrides: Partial<PromptProps> = {}) {
  const props = makeProps(overrides);
  const holder: { current?: ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(createElement(NewSessionPrompt, props));
  });
  if (!holder.current) {
    throw new Error('prompt did not mount');
  }
  return { props, renderer: holder.current };
}

describe('NewSessionPrompt behind App Lock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    unlock.status = 'unlocked';
    expect(i18n.t('agentChat.newSession.promptPlaceholder')).not.toBe('');
  });

  it.each(['locked', 'preference-loading'] as const)(
    'does not auto-focus and blurs the input while %s',
    async status => {
      unlock.status = status;
      const { renderer } = await mountPrompt({ autoFocusOnMount: true });

      expect(findPromptInput(renderer).props.autoFocus).toBe(false);
      expect(promptInput.blur).toHaveBeenCalled();

      renderer.unmount();
    }
  );

  it('preserves auto-focus behavior when unlocked', async () => {
    const { renderer } = await mountPrompt();
    expect(findPromptInput(renderer).props.autoFocus).toBe(true);
    renderer.unmount();

    const shared = await mountPrompt({ shareId: 'share-1' });
    expect(findPromptInput(shared.renderer).props.autoFocus).toBe(false);
    shared.renderer.unmount();

    const vetoed = await mountPrompt({ autoFocusOnMount: false });
    expect(findPromptInput(vetoed.renderer).props.autoFocus).toBe(false);
    vetoed.renderer.unmount();
  });

  it('blurs and drops auto-focus when the app locks while mounted', async () => {
    const { props, renderer } = await mountPrompt();
    expect(findPromptInput(renderer).props.autoFocus).toBe(true);
    promptInput.blur.mockClear();

    unlock.status = 'locked';
    await act(() => {
      renderer.update(createElement(NewSessionPrompt, props));
    });

    expect(findPromptInput(renderer).props.autoFocus).toBe(false);
    expect(promptInput.blur).toHaveBeenCalled();

    renderer.unmount();
  });
});
