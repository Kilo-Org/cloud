import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { type AppLockStatus, AppUnlockStatusContext } from '@/lib/app-unlock-status-context';
import { i18n } from '@/i18n';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';

import { NewSessionPrompt } from '@/components/agents/new-session-prompt';

const promptInput = vi.hoisted(() => ({
  focus: vi.fn<() => void>(),
  blur: vi.fn<() => void>(),
}));

vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));

vi.mock('react-native', async () => {
  const React = await import('react');
  const TextInput = React.forwardRef(function MockTextInput(
    props: Record<string, unknown>,
    ref: React.Ref<unknown>
  ) {
    React.useImperativeHandle(ref, () => promptInput, []);
    return React.createElement('TextInput', props);
  });
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    I18nManager: { isRTL: false },
    InputAccessoryView: 'InputAccessoryView',
    Keyboard: { dismiss: vi.fn() },
    Platform: { OS: 'android' },
    Pressable: 'Pressable',
    Text: 'Text',
    TextInput,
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

const PROMPT_PLACEHOLDER = i18n.t('agentChat.newSession.promptPlaceholder');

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

/** The prompt surface's one editable field, found by its own character cap. */
function findPromptInput(renderer: ReactTestRenderer) {
  return renderer.root.find(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'TextInput' &&
      node.props.maxLength === CLOUD_AGENT_PROMPT_MAX_LENGTH
  );
}

function promptView(overrides: Partial<PromptProps>, appLockStatus: AppLockStatus) {
  return createElement(
    AppUnlockStatusContext.Provider,
    { value: appLockStatus },
    createElement(NewSessionPrompt, makeProps(overrides))
  );
}

async function mountPrompt(
  overrides: Partial<PromptProps> = {},
  appLockStatus: AppLockStatus = 'unlocked'
): Promise<ReactTestRenderer> {
  const holder: { current?: ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(promptView(overrides, appLockStatus));
  });
  if (!holder.current) {
    throw new Error('prompt did not mount');
  }
  return holder.current;
}

async function rerenderPrompt(
  renderer: ReactTestRenderer,
  overrides: Partial<PromptProps>,
  appLockStatus: AppLockStatus
): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.update(promptView(overrides, appLockStatus));
  });
}

/** Type through the input's own handler, the way the native field reports it. */
function typeDraft(renderer: ReactTestRenderer, draft: string) {
  const props = findPromptInput(renderer).props as { onChangeText: (text: string) => void };
  act(() => {
    props.onChangeText(draft);
  });
}

describe('NewSessionPrompt accessible name', () => {
  beforeEach(() => {
    // The catalogs are loaded once; a previous suite cannot change this copy.
    expect(PROMPT_PLACEHOLDER).not.toBe('');
    promptInput.focus.mockReset();
    promptInput.blur.mockReset();
  });

  it('names the empty prompt field with the placeholder copy', async () => {
    const renderer = await mountPrompt();

    const input = findPromptInput(renderer);
    expect(input.props.accessibilityLabel).toBe(PROMPT_PLACEHOLDER);
    expect(input.props.defaultValue).toBeUndefined();

    renderer.unmount();
  });

  it('keeps the name after the draft becomes the field content', async () => {
    const renderer = await mountPrompt();
    const draft = 'Halve the nightly build time';

    typeDraft(renderer, draft);

    const typed = findPromptInput(renderer);
    expect(typed.props.accessibilityLabel).toBe(PROMPT_PLACEHOLDER);
    expect(typed.props.accessibilityLabel).not.toBe(draft);
    // The draft stays the field's value, seeded through the uncontrolled input.
    expect(typed.props.placeholder).toBe(PROMPT_PLACEHOLDER);

    renderer.unmount();
  });

  it('keeps the name when the field holds only whitespace', async () => {
    const renderer = await mountPrompt({ initialPrompt: '   ' });

    const input = findPromptInput(renderer);
    expect(input.props.accessibilityLabel).toBe(PROMPT_PLACEHOLDER);
    expect(input.props.defaultValue).toBe('   ');

    renderer.unmount();
  });

  it.each(['locked', 'preference-loading'] as const)(
    'does not focus the prompt field while %s',
    async status => {
      const renderer = await mountPrompt({ autoFocusOnMount: true }, status);

      expect(promptInput.focus).not.toHaveBeenCalled();

      renderer.unmount();
    }
  );

  it('focuses on arrival once the lock preference resolves unlocked', async () => {
    const renderer = await mountPrompt({ autoFocusOnMount: true }, 'preference-loading');
    expect(promptInput.focus).not.toHaveBeenCalled();

    await rerenderPrompt(renderer, { autoFocusOnMount: true }, 'unlocked');
    expect(promptInput.focus).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('focuses once when the host grant arrives after the lock preference resolves', async () => {
    const renderer = await mountPrompt({ autoFocusOnMount: false }, 'unlocked');
    expect(promptInput.focus).not.toHaveBeenCalled();

    await rerenderPrompt(renderer, { autoFocusOnMount: true }, 'unlocked');
    expect(promptInput.focus).toHaveBeenCalledTimes(1);
    promptInput.blur.mockClear();

    await rerenderPrompt(renderer, { autoFocusOnMount: true }, 'locked');
    expect(promptInput.blur).toHaveBeenCalledTimes(1);

    await rerenderPrompt(renderer, { autoFocusOnMount: true }, 'unlocked');
    expect(promptInput.focus).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('blurs the prompt field when the app locks and does not refocus on unlock', async () => {
    const renderer = await mountPrompt({ autoFocusOnMount: true }, 'unlocked');
    expect(promptInput.focus).toHaveBeenCalledTimes(1);
    promptInput.blur.mockClear();

    await rerenderPrompt(renderer, { autoFocusOnMount: true }, 'locked');
    expect(promptInput.blur).toHaveBeenCalledTimes(1);

    await rerenderPrompt(renderer, { autoFocusOnMount: true }, 'unlocked');
    expect(promptInput.focus).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('does not focus after unlocking when the arrival decision settled locked', async () => {
    const renderer = await mountPrompt({ autoFocusOnMount: true }, 'locked');

    await rerenderPrompt(renderer, { autoFocusOnMount: true }, 'unlocked');
    expect(promptInput.focus).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it.each([
    {
      case: 'the host declines arrival focus',
      overrides: { autoFocusOnMount: false },
    },
    {
      case: 'a share prefill populates the prompt',
      overrides: { autoFocusOnMount: true, shareId: 'share-1' },
    },
  ])('does not focus on arrival when $case', async ({ overrides }) => {
    const renderer = await mountPrompt(overrides, 'unlocked');

    expect(promptInput.focus).not.toHaveBeenCalled();

    renderer.unmount();
  });
});
