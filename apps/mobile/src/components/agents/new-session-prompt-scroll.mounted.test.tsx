/* eslint-disable max-lines -- The scroll gate and both clip-edge fade bands share one native-mock harness and the same mount helpers, so a second file would duplicate that harness. */
import { createElement, Profiler, useRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import {
  NEW_SESSION_PROMPT_DEFAULT_LINES,
  NEW_SESSION_PROMPT_LINE_HEIGHT,
  resolveNewSessionPromptHeight,
} from '@/components/agents/chat-composer-input-height';
import {
  findPromptInput,
  makeProps,
  mountPrompt,
  type PromptProps,
  promptView,
} from './new-session-prompt.mounted.test-helpers';

/**
 * The platform the component reads at render. The input's scroll gate is the
 * reported content height on Android and unconditional on iOS, so each case
 * picks the platform before it mounts.
 */
const platform = vi.hoisted(() => ({ OS: 'ios' as 'android' | 'ios' }));

/**
 * The keyboard's motion progress. The field grows from its keyboard-closed
 * floor to its keyboard-open floor with it, so a case that needs the field
 * closed sets it to zero. The setup's mock is a fixed zero; this suite reads
 * and sets the value.
 */
const keyboardMotion = vi.hoisted(() => ({ value: 0 }));
const keyboardDismissMock = vi.hoisted(() => vi.fn());

vi.mock('@/components/keyboard-motion-provider', () => ({
  useKeyboardMotionProgress: () => keyboardMotion,
}));

vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));

/**
 * The platform reaches the component through `Platform.OS`, and the fade band's
 * top edge is a module-level constant, so a case re-imports the component after
 * the platform flips and re-registers this factory for that import.
 */
function reactNativeMock() {
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    I18nManager: { isRTL: false },
    InputAccessoryView: 'InputAccessoryView',
    Keyboard: { dismiss: keyboardDismissMock },
    Platform: platform,
    Pressable: 'Pressable',
    Text: 'Text',
    TextInput: 'TextInput',
    View: 'View',
    useWindowDimensions: () => ({ fontScale: 1, height: 891, scale: 2.625, width: 411 }),
  };
}

vi.mock('react-native', reactNativeMock);

vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  createAnimatedComponent: (component: unknown) => component,
  FadeIn: { duration: vi.fn() },
  FadeOut: { duration: vi.fn() },
  useAnimatedStyle: (factory: () => object) => factory(),
  // The field writes the offset during an event and the fade reads it on the
  // render that event causes, so the value has to outlive that render.
  useSharedValue: <T,>(value: T) => useRef({ value }).current,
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

/** The field's own height with no frame measurement: the three-line floor. */
const PROMPT_HEIGHT = resolveNewSessionPromptHeight(
  NEW_SESSION_PROMPT_LINE_HEIGHT,
  NEW_SESSION_PROMPT_DEFAULT_LINES
);

/**
 * Mount the prompt again after the platform flips. The band offsets and the
 * clip edges are module-level constants read at import, so the component must be
 * re-imported for the new platform. The persistent `vi.mock` factory is cached,
 * so `doMock` re-registers it for the fresh import and `resetModules` clears the
 * module cache.
 */
async function mountPromptAfterPlatformChange(overrides: Partial<PromptProps> = {}) {
  vi.doMock('react-native', reactNativeMock);
  vi.resetModules();
  const { NewSessionPrompt: PlatformPrompt } =
    await import('@/components/agents/new-session-prompt');
  const { createElement: createPlatformElement } = await import('react');
  const { act: platformAct, TestRenderer: PlatformRenderer } = await import('@/test/renderer');

  const holder: { current?: ReactTestRenderer } = {};
  await platformAct(async () => {
    await Promise.resolve();
    holder.current = PlatformRenderer.create(
      createPlatformElement(PlatformPrompt, makeProps(overrides))
    );
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('prompt did not mount');
  }
  return { platformAct, renderer };
}

/** Report the draft's laid-out height the way the native field does. */
function reportContentHeight(renderer: ReactTestRenderer, height: number) {
  const props = findPromptInput(renderer).props as {
    onContentSizeChange: (event: { nativeEvent: { contentSize: { height: number } } }) => void;
  };
  act(() => {
    props.onContentSizeChange({ nativeEvent: { contentSize: { height } } });
  });
}

describe('NewSessionPrompt input scroll gate', () => {
  beforeEach(() => {
    platform.OS = 'ios';
  });

  it('scrolls the iOS field before any content size report', async () => {
    const renderer = await mountPrompt();

    // Fabric reports the content size only when the field's frame changes, and
    // this field's frame does not change while the user types.
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(true);

    renderer.unmount();
  });

  it('keeps the Android field fixed until the draft reaches the field height', async () => {
    platform.OS = 'android';
    const renderer = await mountPrompt();

    expect(findPromptInput(renderer).props.scrollEnabled).toBe(false);

    reportContentHeight(renderer, PROMPT_HEIGHT - 1);
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(false);

    reportContentHeight(renderer, PROMPT_HEIGHT);
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(true);

    renderer.unmount();
  });
});

/** The input's `py-2` in dp: NativeWind's native rem is 14, so the utility is 7. */
const PROMPT_INPUT_INSET = 7;
/**
 * A scroll offset where the two platforms' cut lines differ: 10 points into the
 * line under iOS's field top, which is 17 points into the line under Android's
 * text box.
 */
const SCROLLED_OFFSET = PROMPT_INPUT_INSET + 10;

/** A fade band over a cut line: the edge it sits on and how tall it is. */
function findFade(renderer: ReactTestRenderer, edge: 'bottom' | 'top') {
  const node = findFadeBands(renderer, edge)[0];
  if (!node) {
    throw new Error(`no ${edge} fade band`);
  }
  const [frame, size] = node.props.style as [
    { bottom?: number; top?: number },
    { height?: number },
  ];
  return edge === 'top'
    ? { height: size.height, top: frame.top }
    : { bottom: frame.bottom, height: size.height };
}

/** Every fade band over a cut line, in render order. */
function findFadeBands(renderer: ReactTestRenderer, edge: 'bottom' | 'top') {
  return renderer.root.findAll(node => {
    if (typeof node.type !== 'string' || (node.type as string) !== 'Animated.View') {
      return false;
    }
    const style = node.props.style as unknown;
    if (!Array.isArray(style)) {
      return false;
    }
    const [frame] = style as [{ bottom?: number; top?: number }];
    return frame[edge] !== undefined;
  });
}

/** Report the field's scroll offset the way the native field does. */
function reportScrollOffset(
  renderer: ReactTestRenderer,
  y: number,
  flush: (callback: () => void) => unknown
) {
  const props = findPromptInput(renderer).props as {
    onScroll: (event: { nativeEvent: { contentOffset: { y: number } } }) => void;
  };
  flush(() => {
    props.onScroll({ nativeEvent: { contentOffset: { y } } });
  });
}

describe('NewSessionPrompt top fade band', () => {
  beforeEach(() => {
    platform.OS = 'ios';
  });

  it('fades from the field top on iOS, where the text view clips at its bounds', async () => {
    const renderer = await mountPrompt();

    reportScrollOffset(renderer, SCROLLED_OFFSET, act);

    // The text view draws scrolled text through its padding and cuts it at its
    // own bounds, so the band starts at the field's top edge, and the offset
    // has to pass the padding before it reaches the cut line. That leaves 10
    // points of the cut line above the edge and 14 below it. iOS adds its
    // quarter-line ramp (6 points at the 24-point line), so the band would reach
    // 16 points and the 14 points inside the field cap it: the whole cut line
    // fades. The shipped `min(visible, hidden)` rule gave 10, which left the
    // clipped ascenders at full contrast.
    expect(findFade(renderer, 'top')).toEqual({ height: 14, top: 0 });

    renderer.unmount();
  });

  it('fades from the text box on Android, where the edit text clips at its padding', async () => {
    platform.OS = 'android';
    // The band's top edge is a module-level constant, so the component must be
    // re-imported after the platform flips.
    const { platformAct, renderer } = await mountPromptAfterPlatformChange();

    reportScrollOffset(renderer, SCROLLED_OFFSET, platformAct);

    // The edit text cuts its text at the padding, so the band starts at the
    // text box, where the offset already measures the cut: 17 points past the
    // top edge and 7 inside it. Android passes no ramp and keeps the shipped
    // `min(visible, hidden)` rule, so the band stays at those 7 points: its
    // rendering is not proven on a device and must not change.
    expect(findFade(renderer, 'top')).toEqual({ height: 7, top: PROMPT_INPUT_INSET });

    renderer.unmount();
  });
});

/**
 * A scroll offset where the iOS field's bottom edge lands inside its line: with
 * the three-line field, the edge falls 19 points into the line.
 */
const BOTTOM_SCROLLED_OFFSET = 12;

/**
 * A scroll offset that leaves the bottom line 88% inside the field: the
 * three-line field puts the cut edge at the offset plus 79 points, so 14.12
 * lands it 21.12 points into the line and 2.88 points of the line's box are
 * past the edge.
 */
const ALMOST_WHOLE_LINE_SCROLLED_OFFSET = 14.12;

describe('NewSessionPrompt iOS keyboard Done accessory', () => {
  beforeEach(() => {
    keyboardDismissMock.mockReset();
  });

  it('wires an InputAccessoryView Done button on iOS that dismisses the keyboard', async () => {
    platform.OS = 'ios';
    const { platformAct, renderer } = await mountPromptAfterPlatformChange();
    const input = findPromptInput(renderer);
    const accessoryId = input.props.inputAccessoryViewID as string | undefined;
    expect(accessoryId).toBeTruthy();

    const accessory = renderer.root.find(node => String(node.type) === 'InputAccessoryView');
    expect(accessory.props.nativeID).toBe(accessoryId);

    const doneButton = accessory.find(
      node => String(node.type) === 'Pressable' && node.props.accessibilityRole === 'button'
    );
    expect(String(doneButton.props.className)).toContain('min-h-[44px]');
    expect(String(doneButton.props.className)).toContain('min-w-[44px]');
    await platformAct(() => {
      (doneButton.props.onPress as () => void)();
    });

    expect(keyboardDismissMock).toHaveBeenCalledTimes(1);
    await platformAct(() => {
      renderer.unmount();
    });
  });

  it('omits the iOS keyboard accessory on Android', async () => {
    platform.OS = 'android';
    const { platformAct, renderer } = await mountPromptAfterPlatformChange();
    const input = findPromptInput(renderer);
    expect(input.props.inputAccessoryViewID).toBeUndefined();
    const accessories = renderer.root.findAll(node => String(node.type) === 'InputAccessoryView');
    expect(accessories).toHaveLength(0);
    await platformAct(() => {
      renderer.unmount();
    });
  });
});

describe('NewSessionPrompt bottom fade band', () => {
  beforeEach(() => {
    platform.OS = 'ios';
    keyboardMotion.value = 0;
  });

  it('fades the cut bottom line at the field bottom on iOS', async () => {
    const renderer = await mountPrompt();

    reportScrollOffset(renderer, BOTTOM_SCROLLED_OFFSET, act);

    // The text view clips at its own bounds, so the band's bottom is the field's
    // bottom, and the cut edge is the scroll offset plus the field's rendered
    // height, one inset below the first line box's start: 19 points into the
    // line, so 5 points of it are past the edge and 19 are inside. The 6-point
    // iOS ramp doubles the hidden 5, and the band is 10 points. The shipped
    // `min(visible, hidden)` rule gave 5.
    expect(findFade(renderer, 'bottom')).toEqual({ bottom: 0, height: 10 });

    renderer.unmount();
  });

  it('fades the descenders of a bottom line that is almost wholly visible', async () => {
    const renderer = await mountPrompt();

    // A slow scroll stops before the line leaves the field: at this offset the
    // bottom edge sits 21.12 points into the line, so the line is 88% visible
    // and 2.88 points of its box — the clipped descenders, the 'g' in 'eight' —
    // are past the edge. The shipped rule gave those 2.88 points, a band too
    // thin to fade a descender, which then ended flat at full contrast. The
    // 6-point iOS ramp doubles the hidden part, and the band is 5.76 points.
    reportScrollOffset(renderer, ALMOST_WHOLE_LINE_SCROLLED_OFFSET, act);

    const band = findFade(renderer, 'bottom');
    expect(band.bottom).toBe(0);
    expect(band.height).toBeCloseTo(5.76, 5);

    renderer.unmount();
  });

  it('draws no bottom band on Android', async () => {
    platform.OS = 'android';
    // The top band's clip edge is a module-level constant, so the component
    // must be re-imported after the platform flips.
    const { platformAct, renderer } = await mountPromptAfterPlatformChange();

    reportScrollOffset(renderer, BOTTOM_SCROLLED_OFFSET, platformAct);

    // The band ships on iOS only, where the bottom cut was measured. The
    // Android field keeps its current bottom edge.
    expect(findFadeBands(renderer, 'bottom')).toEqual([]);

    renderer.unmount();
  });

  it('sizes the band to the field height while the keyboard motion is partway', async () => {
    // The field renders between its keyboard-closed floor and its
    // keyboard-open floor while the keyboard lands, so the band's cut edge
    // moves with it. One closed line and three open lines put the rendered
    // height at 50 points a quarter of the way through the motion, which places
    // the cut edge 9 points into its line: the edge leaves 15 points of the line
    // past it, so the band takes the 9 points inside the field. The closed
    // height would place the edge 21 points in and make the band 6, the open
    // height would place it 21 points in and make it 6 as well.
    const closedHeight = resolveNewSessionPromptHeight(NEW_SESSION_PROMPT_LINE_HEIGHT, 1);
    const openHeight = resolveNewSessionPromptHeight(
      NEW_SESSION_PROMPT_LINE_HEIGHT,
      NEW_SESSION_PROMPT_DEFAULT_LINES
    );
    const progress = 0.25;
    const renderedHeight = closedHeight + (openHeight - closedHeight) * progress;
    const scrollY = 14;

    // The precondition: the motion renders the field at 50 points.
    expect(renderedHeight).toBe(50);

    keyboardMotion.value = progress;
    const renderer = await mountPrompt({
      frameHeight: 2000,
      keyboardClosedFrameHeight: 2000,
      keyboardClosedLineCount: 1,
      lineCount: NEW_SESSION_PROMPT_DEFAULT_LINES,
    });

    reportScrollOffset(renderer, scrollY, act);

    // The text view clips at its own bounds, so the band's bottom is the field's
    // bottom at its rendered height, and the cut edge is the scroll offset plus
    // that height, one inset below the first line box's start.
    expect(findFade(renderer, 'bottom')).toEqual({ bottom: 0, height: 9 });

    keyboardMotion.value = 0;
    renderer.unmount();
  });
});

/**
 * Mount the prompt behind a Profiler so a test can count the commits caused by
 * content-height reports. The Profiler wraps the whole prompt, so any state
 * update that renders the prompt (or its subtree) is counted.
 */
async function mountPromptWithCommitProbe(overrides: Partial<PromptProps> = {}) {
  const commits = { count: 0 };
  const element = createElement(
    Profiler,
    {
      id: 'new-session-prompt-commits',
      onRender: () => {
        commits.count += 1;
      },
    },
    promptView(overrides)
  );
  const holder: { current?: ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(element);
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('prompt did not mount');
  }
  return { commits, element, renderer };
}

describe('NewSessionPrompt content-height render gate', () => {
  beforeEach(() => {
    platform.OS = 'android';
    keyboardMotion.value = 0;
  });

  it('does not re-render for unchanged-height reports and renders only when scrollability crosses', async () => {
    const { commits, renderer } = await mountPromptWithCommitProbe();
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(false);
    commits.count = 0;

    // Reports that stay below the field height keep the same scroll decision,
    // so the toolbar, strip and controls must not render again.
    reportContentHeight(renderer, PROMPT_HEIGHT - 20);
    reportContentHeight(renderer, PROMPT_HEIGHT - 10);
    reportContentHeight(renderer, PROMPT_HEIGHT - 10);
    expect(commits.count).toBe(0);
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(false);

    // Crossing the threshold schedules one render and flips the gate.
    reportContentHeight(renderer, PROMPT_HEIGHT);
    expect(commits.count).toBe(1);
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(true);

    // Further growth while already scrollable is still render-free.
    reportContentHeight(renderer, PROMPT_HEIGHT + 40);
    expect(commits.count).toBe(1);
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(true);

    // Crossing back below the threshold flips the gate once more.
    reportContentHeight(renderer, PROMPT_HEIGHT - 1);
    expect(commits.count).toBe(2);
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(false);

    renderer.unmount();
  });

  it('recomputes scrollability from the stored height after the prompt geometry changes without a new report', async () => {
    const { commits, element, renderer } = await mountPromptWithCommitProbe({
      frameHeight: 2000,
      keyboardClosedFrameHeight: 2000,
    });
    const layoutViews = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'View' &&
        typeof node.props.onLayout === 'function'
    );
    expect(layoutViews).toHaveLength(2);
    const firstLayoutView = layoutViews[0];
    const secondLayoutView = layoutViews[1];
    if (!firstLayoutView || !secondLayoutView) {
      throw new Error('layout views missing');
    }
    await act(() => {
      (firstLayoutView.props.onLayout as (event: unknown) => void)({
        nativeEvent: { layout: { height: 20 } },
      });
      (secondLayoutView.props.onLayout as (event: unknown) => void)({
        nativeEvent: { layout: { height: 30 } },
      });
    });

    // The three-line field is 86pt high; 60pt of draft does not scroll.
    reportContentHeight(renderer, 60);
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(false);
    commits.count = 0;

    // A shorter frame lowers the prompt to one line (38pt), so the stored 60pt
    // draft now crosses the threshold on this render, with no new report.
    await act(() => {
      renderer.update(
        createElement(
          Profiler,
          {
            id: 'new-session-prompt-commits',
            onRender: () => {
              commits.count += 1;
            },
          },
          promptView({
            frameHeight: 70,
            keyboardClosedFrameHeight: 70,
          })
        )
      );
    });
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(true);

    // Restoring the roomy frame raises the threshold again; the same stored
    // height is now below it.
    await act(() => {
      renderer.update(element);
    });
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(false);

    renderer.unmount();
  });

  it('resets the scroll offset and mounts no fade band when a content report fits again', async () => {
    const renderer = await mountPrompt();
    reportContentHeight(renderer, PROMPT_HEIGHT + 20);
    reportScrollOffset(renderer, SCROLLED_OFFSET, act);
    expect(findFadeBands(renderer, 'top')).toHaveLength(1);

    reportContentHeight(renderer, PROMPT_HEIGHT - 1);
    expect(findPromptInput(renderer).props.scrollEnabled).toBe(false);
    expect(findFadeBands(renderer, 'top')).toHaveLength(0);

    renderer.unmount();
  });
});
