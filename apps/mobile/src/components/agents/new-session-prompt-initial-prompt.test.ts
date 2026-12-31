/* eslint-disable max-lines -- The shared native hook mocks support prompt seeding and merged control-order regression coverage in one suite. */
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AgentMode } from '@/components/agents/mode-selector';
import { ComposerPasteButton } from '@/components/agents/composer-paste-button';
import { NewSessionPromptControls as renderPromptControls } from '@/components/agents/new-session-prompt-controls';
import { Text as renderText } from '@/components/ui/text';
import { RemainingCharactersCounter as renderCounter } from '@/components/ui/remaining-characters-counter';
import { VoiceInputButton, VoiceInputStatus } from '@/components/voice-input-control';
import { ICON_TARGET_BOX_CLASS } from '@/lib/a11y/tap-target';
import type * as VoiceInputDraft from '@/lib/voice-input/voice-input-draft';

import '@/i18n';
import * as ReactI18next from 'react-i18next';

const layoutDirection = vi.hoisted(() => ({ isRTL: false }));
const keyboardMotion = vi.hoisted(() => ({ value: 0 }));
const appLockStatus = vi.hoisted(() => ({
  value: 'unlocked' as 'preference-loading' | 'locked' | 'unlocked',
}));
vi.mock('@/components/keyboard-motion-provider', () => ({
  useKeyboardMotionProgress: () => keyboardMotion,
}));
const TEXT_DIRECTIONS = [
  { direction: 'LTR', isRTL: false, style: undefined },
  {
    direction: 'RTL',
    isRTL: true,
    style: [{ writingDirection: 'rtl' }, undefined, undefined],
  },
];

vi.mock('@rn-primitives/slot', () => ({ Text: 'SlotText' }));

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

const onChangeTextMock = vi.fn();
const pasteClipboardImageMock = vi.hoisted(() => vi.fn());
/** Captures the options the composer hands the clipboard hint. */
const clipboardHintOptions = vi.hoisted(() => ({
  current: null as { addText?: (text: string) => void } | null,
}));

// ── React hooks (real useEffect needs rendering context, so mock all hooks) ──
vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useCallback: vi.fn(<T extends (...args: never[]) => unknown>(fn: T) => fn),
    useContext: vi.fn(() => undefined),
    useEffect: vi.fn((fn: React.EffectCallback) => {
      fn();
    }),
    useId: vi.fn(() => 'test-accessory-id'),
    // Without a renderer a previous value cannot be cached, so every call
    // recomputes — the same result, just uncached.
    useMemo: vi.fn(<T>(factory: () => T) => factory()),
    useRef: vi.fn(<T>(initial: T) => {
      const ref: React.RefObject<T> = { current: initial };
      return ref;
    }),
    useState: vi.fn(
      <T>(initial: T | (() => T)) =>
        [
          typeof initial === 'function' ? (initial as () => T)() : initial,
          vi.fn() as () => void,
        ] as [T, (value: T) => void]
    ),
  };
});

// ── react-native ────────────────────────────────────────────────────
const dimensions = vi.hoisted(() => ({
  current: { fontScale: 1, height: 800, scale: 1, width: 400 },
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibility: vi.fn(),
  },
  InputAccessoryView: 'InputAccessoryView',
  Keyboard: {
    addListener: vi.fn(() => ({ remove: vi.fn() })),
    dismiss: vi.fn(),
  },
  I18nManager: layoutDirection,
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  Text: 'Text',
  TextInput: 'TextInput',
  useWindowDimensions: () => dimensions.current,
  View: 'View',
}));

vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  createAnimatedComponent: (component: unknown) => component,
  FadeIn: { duration: vi.fn() },
  FadeOut: { duration: vi.fn() },
  // The composer's top fade resizes on the UI thread; there is none here, so
  // the style factory runs once and the shared value is a plain box.
  useAnimatedStyle: (factory: () => object) => factory(),
  useSharedValue: <T>(value: T) => ({ value }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));

// ── icons ──────────────────────────────────────────────────────────
vi.mock('@/components/ui/icons', () => ({
  ClipboardPaste: () => null,
  CornerDownLeft: () => null,
  Paperclip: () => null,
}));

vi.mock('sonner-native', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

// ── sub-components ─────────────────────────────────────────────────
vi.mock('@/components/agents/attachment-preview-strip', () => ({
  AttachmentPreviewStrip: () => null,
}));

vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: () => null,
}));

vi.mock('@/components/agents/chat-toolbar', () => ({
  ChatToolbar: 'ChatToolbar',
}));

const voiceInputAvailable = vi.hoisted(() => ({ current: false }));

vi.mock('@/components/query-error', () => ({
  QueryError: 'QueryError',
}));

vi.mock('@/components/voice-input-control', () => ({
  VoiceInputButton: () => null,
  VoiceInputStatus: () => null,
}));

// ── hooks ──────────────────────────────────────────────────────────
vi.mock('@/lib/app-unlock-status-context', () => ({
  useAppLockStatus: () => appLockStatus.value,
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    card: '#fff',
    foreground: '#000',
    mutedForeground: '#666',
    primaryForeground: '#fff',
  }),
}));

const returnSendsMessage = vi.hoisted(() => ({ current: false }));

vi.mock('@/lib/hooks/use-return-sends-message-preference', () => ({
  useReturnSendsMessagePreference: () => ({
    returnSendsMessage: returnSendsMessage.current,
    hasLoaded: true,
    setReturnSendsMessage: vi.fn(),
  }),
}));

vi.mock('@/lib/agent-attachments/use-clipboard-paste', () => ({
  useClipboardPaste: (options: { addText?: (text: string) => void }) => {
    clipboardHintOptions.current = options;
    return {
      visible: false,
      refresh: vi.fn(),
      paste: pasteClipboardImageMock,
    };
  },
}));

const sharePrefillControl = vi.hoisted(() => ({
  current: null as null | {
    failed: boolean;
    retry: () => void;
    dismiss: () => void;
  },
}));

vi.mock('@/lib/share-prefill', () => ({ useSharePrefill: () => sharePrefillControl.current }));

const voiceHookOptions = vi.hoisted(() => ({
  current: null as null | {
    getDraft: () => string;
    onTranscript: (transcript: string) => void;
  },
}));

vi.mock('@/lib/voice-input/use-voice-input', () => ({
  useVoiceInput: (options: {
    getDraft: () => string;
    onTranscript: (transcript: string) => void;
  }) => {
    voiceHookOptions.current = options;
    return {
      abort: vi.fn(),
      available: voiceInputAvailable.current,
      isActive: false,
      settleBeforeSubmit: vi.fn(),
      status: 'idle' as const,
      toggle: vi.fn(),
    };
  },
}));

vi.mock('@/lib/voice-input/voice-input-draft', async importOriginal => {
  const actual = await importOriginal<typeof VoiceInputDraft>();
  return {
    ...actual,
    applyVoiceDraftToInput: vi.fn(),
  };
});

// ── helpers ────────────────────────────────────────────────────────
type Node = { props?: Record<string, unknown> } | null | undefined | string | number | boolean;
type ElementType = string | ((...args: never[]) => unknown);

function findElementByType(
  node: Node,
  target: ElementType,
  accessibilityLabel?: string
): Record<string, unknown> | null {
  if (node === null || typeof node !== 'object') {
    return null;
  }
  const props = node.props ?? {};
  const children = props.children;
  const nodeType = (node as { type?: unknown }).type;
  if (
    nodeType === target &&
    (accessibilityLabel === undefined || props.accessibilityLabel === accessibilityLabel)
  ) {
    return node.props ?? {};
  }
  if (nodeType === renderText) {
    return findElementByType(
      renderText(props as React.ComponentProps<typeof renderText>),
      target,
      accessibilityLabel
    );
  }
  if (nodeType === renderCounter) {
    return findElementByType(
      renderCounter(props as React.ComponentProps<typeof renderCounter>),
      target,
      accessibilityLabel
    );
  }
  if (nodeType === renderPromptControls) {
    return findElementByType(
      renderPromptControls(props as React.ComponentProps<typeof renderPromptControls>),
      target,
      accessibilityLabel
    );
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findElementByType(child as Node, target, accessibilityLabel);
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * The remaining-characters row's `Text` props, or null when the row is absent.
 * The row carries its phrase as its visible text, so it is found by that text,
 * through the same descent as `findElementByType`.
 */
function findCounterText(node: Node): Record<string, unknown> | null {
  if (node === null || typeof node !== 'object') {
    return null;
  }
  const props = node.props ?? {};
  const nodeType = (node as { type?: unknown }).type;
  if (nodeType === renderCounter) {
    return findCounterText(renderCounter(props as React.ComponentProps<typeof renderCounter>));
  }
  if (nodeType === renderText) {
    return findCounterText(renderText(props as React.ComponentProps<typeof renderText>));
  }
  if (typeof props.children !== 'string' || !props.children.endsWith('characters remaining')) {
    const children = props.children;
    for (const child of Array.isArray(children) ? children : [children]) {
      const found = findCounterText(child as Node);
      if (found) {
        return found;
      }
    }
    return null;
  }
  return props;
}

/**
 * Index of the first `target` node in a pre-order walk, or null when absent.
 * Follows the same descent convention as `findElementByType` (through the
 * `Text` and `NewSessionPromptControls` function components) so the returned
 * order matches how the tree renders, and siblings' subtrees are visited
 * left-to-right.
 */
function findFirstIndexByType(node: Node, target: ElementType): number | null {
  let order = 0;
  const visit = (current: Node): number | null => {
    if (current === null || typeof current !== 'object') {
      return null;
    }
    const props = current.props ?? {};
    const children = props.children;
    const currentOrder = order;
    order += 1;
    const nodeType = (current as { type?: unknown }).type;
    if (nodeType === target) {
      return currentOrder;
    }
    if (nodeType === renderText) {
      return visit(renderText(props as React.ComponentProps<typeof renderText>));
    }
    if (nodeType === renderCounter) {
      return visit(renderCounter(props as React.ComponentProps<typeof renderCounter>));
    }
    if (nodeType === renderPromptControls) {
      return visit(
        renderPromptControls(props as React.ComponentProps<typeof renderPromptControls>)
      );
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      const found = visit(child as Node);
      if (found !== null) {
        return found;
      }
    }
    return null;
  };
  return visit(node);
}

function defaultProps() {
  const voiceInputSettlerRef: React.RefObject<(() => Promise<boolean>) | null> = {
    current: null,
  };
  return {
    attachments: [] as never[],
    attachmentMax: 5,
    isCreating: false,
    isModelsError: false,
    isLoadingModels: false,
    mode: 'code' as AgentMode,
    model: 'anthropic/claude-sonnet-4',
    variant: 'medium',
    modelOptions: [] as never[],
    onChangeText: onChangeTextMock,
    onModeChange: vi.fn(),
    onModelSelect: vi.fn(),
    onAddAttachment: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onRetryAttachment: vi.fn(),
    onMoveAttachment: vi.fn(),
    onReorderAttachments: vi.fn(),
    onRefetchModels: vi.fn(),
    onPrefillAttachments: vi.fn(),
    voiceInputSettlerRef,
  };
}

describe('NewSessionPrompt initialPrompt seed', () => {
  beforeEach(() => {
    sharePrefillControl.current = {
      failed: false,
      retry: vi.fn<() => void>(),
      dismiss: vi.fn<() => void>(),
    };
    voiceInputAvailable.current = false;
    appLockStatus.value = 'unlocked';
    returnSendsMessage.current = false;
    layoutDirection.isRTL = false;
    dimensions.current = { fontScale: 1, height: 800, scale: 1, width: 400 };
    keyboardMotion.value = 0;
  });

  it('shows the prefill failure row with retry and discard only when delivery failed', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');
    const failedControl = {
      failed: true,
      retry: vi.fn<() => void>(),
      dismiss: vi.fn<() => void>(),
    };
    sharePrefillControl.current = failedControl;

    const { SharePrefillFailure } = await import('./share-prefill-failure');

    // eslint-disable-next-line new-cap -- called as plain function, matching repo test convention
    const failed = NewSessionPrompt({ ...defaultProps(), shareId: 'share-1' });
    const row = findElementByType(failed, SharePrefillFailure);
    if (!row) {
      throw new Error('prefill failure row did not render');
    }
    (row.onRetry as () => void)();
    (row.onDismiss as () => void)();
    expect(failedControl.retry).toHaveBeenCalledTimes(1);
    expect(failedControl.dismiss).toHaveBeenCalledTimes(1);

    sharePrefillControl.current = {
      failed: false,
      retry: vi.fn<() => void>(),
      dismiss: vi.fn<() => void>(),
    };
    // eslint-disable-next-line new-cap -- called as plain function, matching repo test convention
    const delivered = NewSessionPrompt({ ...defaultProps(), shareId: 'share-1' });
    expect(findElementByType(delivered, SharePrefillFailure)).toBeNull();
  });

  it.each(TEXT_DIRECTIONS)(
    'shows the seeded counter phrase only near the limit in $direction',
    async ({ isRTL, style }) => {
      const { NewSessionPrompt: renderPrompt } = await import('./new-session-prompt');
      layoutDirection.isRTL = isRTL;
      const shortSeed = renderPrompt({ ...defaultProps(), initialPrompt: 'hello' });
      expect(findCounterText(shortSeed)).toBeNull();

      const element = renderPrompt({
        ...defaultProps(),
        initialPrompt: 'x'.repeat(100_000 - 5),
      });
      expect(findCounterText(element)).toMatchObject({
        children: '5 characters remaining',
        className: 'text-xs font-normal text-muted-foreground',
        style,
      });
    }
  );

  it('does not invoke onChangeText when initialPrompt seeds the uncontrolled input on mount', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');

    onChangeTextMock.mockClear();
    // eslint-disable-next-line new-cap -- called as plain function, matching repo test convention
    NewSessionPrompt({
      ...defaultProps(),
      initialPrompt: 'hello world',
    });

    expect(onChangeTextMock).not.toHaveBeenCalled();
  });

  it('seeds defaultValue with initialPrompt text', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');

    // eslint-disable-next-line new-cap -- plain function call, matching repo test convention
    const element = NewSessionPrompt({
      ...defaultProps(),
      initialPrompt: 'hello world',
    }) as Node;

    const textInputProps = findElementByType(element, 'TextInput');
    expect(textInputProps).not.toBeNull();
    // eslint-disable-next-line typescript-eslint/no-non-null-assertion -- guarded by expect above
    expect(textInputProps!.defaultValue).toBe('hello world');
  });

  it('fires onChangeText when the user types after mount', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');

    onChangeTextMock.mockClear();
    // eslint-disable-next-line new-cap -- plain function call, matching repo test convention
    const element = NewSessionPrompt({
      ...defaultProps(),
      initialPrompt: 'hello world',
    }) as Node;

    const textInputProps = findElementByType(element, 'TextInput');
    expect(textInputProps).not.toBeNull();

    // eslint-disable-next-line typescript-eslint/no-non-null-assertion -- guarded by expect above
    const handleChange = textInputProps!.onChangeText as ((text: string) => void) | undefined;
    expect(handleChange).toEqual(expect.any(Function));
    handleChange?.('hello world, updated');

    expect(onChangeTextMock).toHaveBeenCalledWith('hello world, updated');
  });

  it('leaves defaultValue undefined when initialPrompt is omitted', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');

    // eslint-disable-next-line new-cap -- plain function call, matching repo test convention
    const element = NewSessionPrompt(defaultProps()) as Node;

    const textInputProps = findElementByType(element, 'TextInput');
    expect(textInputProps).not.toBeNull();
    // eslint-disable-next-line typescript-eslint/no-non-null-assertion -- guarded by expect above
    expect(textInputProps!.defaultValue).toBeUndefined();
  });

  it('pastes clipboard text at the reported caret, not at the draft end', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');

    onChangeTextMock.mockClear();
    // eslint-disable-next-line new-cap -- plain function call, matching repo test convention
    const element = NewSessionPrompt({
      ...defaultProps(),
      initialPrompt: 'fix the bug',
    }) as Node;

    const textInputProps = findElementByType(element, 'TextInput') ?? {};
    const reportSelection = textInputProps.onSelectionChange as (event: {
      nativeEvent: { selection: { start: number; end: number } };
    }) => void;
    reportSelection({ nativeEvent: { selection: { start: 4, end: 4 } } });

    clipboardHintOptions.current?.addText?.('really ');

    expect(onChangeTextMock).toHaveBeenCalledWith('fix really the bug');
  });

  it('pastes at the caret returned by a voice transcript', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');

    onChangeTextMock.mockClear();
    // eslint-disable-next-line new-cap -- plain function call, matching repo test convention
    const element = NewSessionPrompt({
      ...defaultProps(),
      initialPrompt: 'fix the bug',
    }) as Node;

    const textInputProps = findElementByType(element, 'TextInput') ?? {};
    const reportSelection = textInputProps.onSelectionChange as (event: {
      nativeEvent: { selection: { start: number; end: number } };
    }) => void;
    reportSelection({ nativeEvent: { selection: { start: 4, end: 4 } } });

    const voice = voiceHookOptions.current;
    if (voice === null) {
      throw new Error('useVoiceInput options were not captured');
    }
    voice.getDraft();
    voice.onTranscript('now');
    expect(onChangeTextMock).toHaveBeenLastCalledWith('fix now the bug');

    clipboardHintOptions.current?.addText?.('X');

    expect(onChangeTextMock).toHaveBeenLastCalledWith('fix nowX the bug');
  });

  it('inserts a newline at the caret returned by a voice transcript', async () => {
    const { NewSessionPrompt: renderPrompt } = await import('./new-session-prompt');
    returnSendsMessage.current = true;
    onChangeTextMock.mockClear();
    const element = renderPrompt({
      ...defaultProps(),
      initialPrompt: 'fix the bug',
    }) as Node;

    const textInputProps = findElementByType(element, 'TextInput') ?? {};
    const reportSelection = textInputProps.onSelectionChange as (event: {
      nativeEvent: { selection: { start: number; end: number } };
    }) => void;
    reportSelection({ nativeEvent: { selection: { start: 4, end: 4 } } });

    const voice = voiceHookOptions.current;
    if (voice === null) {
      throw new Error('useVoiceInput options were not captured');
    }
    voice.getDraft();
    voice.onTranscript('now');

    const controlsProps = findElementByType(element, renderPromptControls);
    const controls: React.ReactElement<{ children: Node[] }> = renderPromptControls(
      controlsProps as React.ComponentProps<typeof renderPromptControls>
    );
    const newline = controls.props.children[2];
    const pressable =
      findElementByType(
        newline,
        'Pressable',
        ReactI18next.getI18n().t('agentChat.composer.insertNewline')
      ) ?? {};
    (pressable.onPress as () => void)();

    expect(onChangeTextMock).toHaveBeenLastCalledWith('fix now\n the bug');
  });

  it('drops a paste that resolves after the input stopped accepting text', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');

    onChangeTextMock.mockClear();
    // eslint-disable-next-line new-cap -- plain function call, matching repo test convention
    NewSessionPrompt({ ...defaultProps(), initialPrompt: 'fix the bug', isCreating: true });

    clipboardHintOptions.current?.addText?.('really ');

    expect(onChangeTextMock).not.toHaveBeenCalled();
  });

  it('renders the paste button wired to the clipboard hint paste path', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');

    // eslint-disable-next-line new-cap -- plain function call, matching repo test convention
    const element = NewSessionPrompt(defaultProps()) as Node;

    const pasteButtonProps = findElementByType(element, ComposerPasteButton);
    expect(pasteButtonProps).not.toBeNull();
    const props = pasteButtonProps ?? {};
    expect(props.onPress).toBe(pasteClipboardImageMock);
    expect(props.disabled).toBe(false);
  });

  it.each([
    { isCreating: false, attachmentMax: 5, paperclipDisabled: false },
    { isCreating: false, attachmentMax: 0, paperclipDisabled: true },
    { isCreating: true, attachmentMax: 5, paperclipDisabled: true },
  ])('preserves control availability and disabled states for %j', async options => {
    const { NewSessionPrompt: renderPrompt } = await import('./new-session-prompt');
    const { isCreating, attachmentMax, paperclipDisabled } = options;
    const element = renderPrompt({ ...defaultProps(), isCreating, attachmentMax });

    const paperclip = findElementByType(
      element,
      'Pressable',
      ReactI18next.getI18n().t('agentChat.composer.addAttachment')
    );
    expect(paperclip).toMatchObject({
      disabled: paperclipDisabled,
      accessibilityState: { disabled: paperclipDisabled },
      // A control-size audit reads the pressable's own rect, so the shared
      // 48dp box is the target and no slop is added on top of it.
      className: expect.stringContaining(ICON_TARGET_BOX_CLASS),
    });
    expect(paperclip?.hitSlop).toBeUndefined();
    expect(findElementByType(element, ComposerPasteButton)).toMatchObject({ disabled: isCreating });
    // The microphone is part of the row whether or not the OS recognizer
    // answers available; a tap says why it cannot start.
    expect(findElementByType(element, VoiceInputButton)).toMatchObject({
      disabled: isCreating,
    });
    expect(findElementByType(element, VoiceInputStatus)).toEqual({ status: 'idle' });
  });

  it('keeps the newline button between the voice status and voice button', async () => {
    const { NewSessionPrompt: renderPrompt } = await import('./new-session-prompt');
    voiceInputAvailable.current = true;
    returnSendsMessage.current = true;
    const element = renderPrompt(defaultProps());
    const controlsProps = findElementByType(element, renderPromptControls);
    expect(controlsProps).not.toBeNull();

    const controls: React.ReactElement<{ children: Node[] }> = renderPromptControls(
      controlsProps as React.ComponentProps<typeof renderPromptControls>
    );
    const [, status, newline, voice] = controls.props.children;

    expect(findElementByType(status, VoiceInputStatus)).not.toBeNull();
    expect(
      findElementByType(
        newline,
        'Pressable',
        ReactI18next.getI18n().t('agentChat.composer.insertNewline')
      )
    ).not.toBeNull();
    expect(findElementByType(voice, VoiceInputButton)).not.toBeNull();
  });

  it('keeps the extracted controls unmounted for clone entry', async () => {
    const { NewSessionPrompt: renderPrompt } = await import('./new-session-prompt');
    voiceInputAvailable.current = true;
    const element = renderPrompt({ ...defaultProps(), isCloneEntry: true });

    expect(findElementByType(element, 'TextInput')).toBeNull();
    expect(findElementByType(element, renderPromptControls)).toBeNull();
  });

  it.each([{ isLoadingModels: false }, { isLoadingModels: true }])(
    'renders the mode/model row above the input (isLoadingModels: $isLoadingModels)',
    async ({ isLoadingModels }) => {
      const { NewSessionPrompt: renderPrompt } = await import('./new-session-prompt');
      const element = renderPrompt({ ...defaultProps(), isLoadingModels }) as Node;

      const toolbarIndex = findFirstIndexByType(element, 'ChatToolbar') ?? -1;
      const inputIndex = findFirstIndexByType(element, 'TextInput') ?? -1;

      expect(toolbarIndex).toBeGreaterThanOrEqual(0);
      expect(inputIndex).toBeGreaterThanOrEqual(0);
      expect(toolbarIndex).toBeLessThan(inputIndex);
    }
  );

  it('keeps the toolbar and states no models error inside the composer', async () => {
    const { NewSessionPrompt: renderPrompt } = await import('./new-session-prompt');
    const element = renderPrompt({
      ...defaultProps(),
      isModelsError: true,
      modelOptions: [],
    }) as Node;

    // The pinned footer names the failed read and carries its Retry.
    expect(findFirstIndexByType(element, 'QueryError')).toBeNull();
    expect(findFirstIndexByType(element, 'ChatToolbar')).toBeGreaterThanOrEqual(0);
  });

  it('gives the input the three-line floor at a large font scale', async () => {
    const { NewSessionPrompt } = await import('./new-session-prompt');
    // Before the host reports a frame, the floor is the preferred three lines
    // at the scaled line height: 24 * 2 * 3 + 14 = 158.
    dimensions.current = { ...dimensions.current, fontScale: 2, height: 500 };

    // eslint-disable-next-line new-cap -- plain function call, matching repo test convention
    const element = NewSessionPrompt(defaultProps()) as Node;
    const input = findElementByType(element, 'TextInput');

    expect(input?.style).toEqual(
      expect.arrayContaining([expect.objectContaining({ height: 158 })])
    );
  });

  it('interpolates from the compact closed preference to the typing preference', async () => {
    const { NewSessionPrompt: renderPrompt } = await import('./new-session-prompt');
    for (const { progress, height } of [
      { progress: -0.1, height: 38 },
      { progress: 0, height: 38 },
      { progress: 0.5, height: 62 },
      { progress: 1, height: 86 },
      { progress: 1.1, height: 86 },
    ]) {
      keyboardMotion.value = progress;
      const element = renderPrompt({
        ...defaultProps(),
        lineCount: 3,
        keyboardClosedLineCount: 1,
      }) as Node;
      const input = findElementByType(element, 'TextInput');

      expect(input?.style).toEqual(expect.arrayContaining([expect.objectContaining({ height })]));
    }
  });

  it('keeps at least one full line when native keyboard progress exceeds its destination', async () => {
    const { NewSessionPrompt: renderPrompt } = await import('./new-session-prompt');
    keyboardMotion.value = 1.1;
    const element = renderPrompt({
      ...defaultProps(),
      lineCount: 1,
      keyboardClosedLineCount: 3,
    }) as Node;
    const input = findElementByType(element, 'TextInput');

    expect(input?.style).toEqual(expect.arrayContaining([expect.objectContaining({ height: 38 })]));
  });
});
