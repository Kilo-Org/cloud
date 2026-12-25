import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import {
  CAPTION_ACTION_BOX_CLASS,
  MIN_TAP_TARGET_DP,
  SECTION_ACTION_FRAME_DP,
  SECTION_ACTION_HIT_SLOP,
  SECTION_ACTION_HIT_SLOP_DP,
  tapTargetReachDp,
  TOUCH_TARGET_DP,
} from '@/lib/a11y/tap-target';

import { MarkdownCodeFence } from './markdown-code-fence';

const mocks = vi.hoisted(() => ({ performCopy: vi.fn(), translationCalls: 0 }));

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => {
    mocks.translationCalls += 1;
    return { t: (key: string) => key };
  },
}));
vi.mock('@/i18n', () => ({ i18n: { language: 'en', t: (key: string) => key } }));
vi.mock('@/components/ui/icons', () => ({ Clipboard: 'Clipboard' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('./code-block', () => ({ CodeBlock: 'CodeBlock' }));
vi.mock('./use-message-copy', () => ({ performCopy: mocks.performCopy }));

// A long line is exactly the fence content that was clipped: the block it goes
// to wraps outside the tool detail sheet instead of scrolling.
const LONG_LINE = 'const handler = (event: ChangeEvent) => applyReducer(state, event.detail);';
const LONG_FENCE = `const a = 1;\n${LONG_LINE}\nreturn initial.state;`;

const palette = {
  textColor: '#111111',
  mutedTextColor: '#666666',
  codeBackground: '#f4f4f4',
  codeSurface: '#f4f4f4',
  diagramSurface: '#f4f4f4',
  borderColor: '#cccccc',
};

type Props = Parameters<typeof MarkdownCodeFence>[0];

function fence(props: Partial<Props> = {}): React.ReactElement {
  return React.createElement(MarkdownCodeFence, {
    code: LONG_LINE,
    language: 'ts',
    palette,
    selectable: false,
    ...props,
  });
}

async function mount(element: React.ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(element);
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

/** The single host element of `type`, whose props the suite reads. */
function hostProps(
  renderer: TestRenderer.ReactTestRenderer,
  type: string
): Record<string, unknown> {
  const node = renderer.root.findAllByType(type as unknown as React.ComponentType<unknown>)[0];
  if (node === undefined) {
    throw new Error(`no ${type} host`);
  }
  return node.props as Record<string, unknown>;
}

function hostCount(renderer: TestRenderer.ReactTestRenderer, type: string): number {
  return renderer.root.findAllByType(type as unknown as React.ComponentType<unknown>).length;
}

describe('MarkdownCodeFence', () => {
  it('draws the fence content with the wrapping code block, not a scroller', async () => {
    const renderer = await mount(fence());
    expect(hostProps(renderer, 'CodeBlock')).toMatchObject({
      code: LONG_LINE,
      language: 'ts',
      selectable: false,
      baseColor: palette.textColor,
    });
    expect(hostCount(renderer, 'ScrollView')).toBe(0);
  });

  it('keeps the fence language in the header and leaves it blank when unnamed', async () => {
    const named = await mount(fence());
    expect(hostProps(named, 'Text')).toMatchObject({
      children: 'ts',
      accessible: true,
      accessibilityLabel: 'ts',
    });

    const unnamed = await mount(fence({ language: null }));
    const chip = hostProps(unnamed, 'Text');
    expect(chip.children).toBe('');
    expect(chip).not.toHaveProperty('accessible');
    expect(chip).not.toHaveProperty('accessibilityLabel');
    expect(hostProps(unnamed, 'CodeBlock')).toMatchObject({ language: null });
  });

  it('copies the fence source through the host handler', async () => {
    const onCopyCode = vi.fn((_code: string) => undefined);
    const renderer = await mount(fence({ onCopyCode }));

    const button = hostProps(renderer, 'Pressable');
    expect(button).toMatchObject({ accessibilityLabel: 'common.copy' });
    act(() => {
      (button.onPress as () => void)();
    });
    expect(onCopyCode).toHaveBeenCalledWith(LONG_LINE);
  });

  it('copies through the shared clipboard helper when the host passes no handler', async () => {
    const renderer = await mount(fence());

    act(() => {
      (hostProps(renderer, 'Pressable').onPress as () => void)();
    });
    expect(mocks.performCopy).toHaveBeenCalledWith(LONG_LINE);
  });

  it('reaches the copy target through the shared compact box', async () => {
    const renderer = await mount(fence());

    // The control keeps a compact box cancelling to the caption line: the box
    // is never larger than that line, and the fence header stays one line tall.
    const button = hostProps(renderer, 'Pressable');
    for (const token of CAPTION_ACTION_BOX_CLASS.split(' ')) {
      expect(String(button.className)).toContain(token);
    }
    expect(String(button.className)).toContain('items-center');
    expect(button.hitSlop).toBe(SECTION_ACTION_HIT_SLOP);
    const rowClasses = renderer.root
      .findAllByType('View' as unknown as React.ComponentType<unknown>)
      .map(node => String(node.props.className));
    expect(rowClasses.some(className => className.split(' ').includes('py-2'))).toBe(true);
    expect(
      tapTargetReachDp(SECTION_ACTION_FRAME_DP, SECTION_ACTION_HIT_SLOP_DP)
    ).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    expect(SECTION_ACTION_FRAME_DP).toBeGreaterThanOrEqual(MIN_TAP_TARGET_DP);
  });

  it('passes a multi-line fence through unchanged', async () => {
    const renderer = await mount(fence({ code: LONG_FENCE }));
    expect(hostProps(renderer, 'CodeBlock')).toMatchObject({ code: LONG_FENCE });
  });

  it('bails out an unchanged fence when its parent republishes', async () => {
    mocks.translationCalls = 0;
    const renderer = await mount(fence());
    // A dropped memo wrapper would run the body (and the hook) twice below.
    expect(mocks.translationCalls).toBe(1);

    await act(async () => {
      await Promise.resolve();
      renderer.update(fence());
    });
    expect(mocks.translationCalls).toBe(1);
  });

  it('keeps the copy handler stable across re-renders and follows the code source', async () => {
    const renderer = await mount(fence());
    const firstPress = hostProps(renderer, 'Pressable').onPress;

    await act(async () => {
      await Promise.resolve();
      renderer.update(fence({ selectable: true }));
    });
    const secondPress = hostProps(renderer, 'Pressable').onPress;
    expect(secondPress).toBe(firstPress);

    mocks.performCopy.mockClear();
    act(() => {
      (secondPress as () => void)();
    });
    expect(mocks.performCopy).toHaveBeenCalledWith(LONG_LINE);

    const nextCode = 'const next = 2;';
    await act(async () => {
      await Promise.resolve();
      renderer.update(fence({ code: nextCode, selectable: true }));
    });
    const thirdPress = hostProps(renderer, 'Pressable').onPress;
    expect(thirdPress).not.toBe(secondPress);
    act(() => {
      (thirdPress as () => void)();
    });
    expect(mocks.performCopy).toHaveBeenCalledWith(nextCode);
  });

  it('dispatches to the latest host copy handler after it changes', async () => {
    const first = vi.fn((_code: string) => undefined);
    const renderer = await mount(fence({ onCopyCode: first }));
    const firstPress = hostProps(renderer, 'Pressable').onPress;

    const second = vi.fn((_code: string) => undefined);
    await act(async () => {
      await Promise.resolve();
      renderer.update(fence({ onCopyCode: second }));
    });
    const secondPress = hostProps(renderer, 'Pressable').onPress;
    expect(secondPress).not.toBe(firstPress);

    act(() => {
      (secondPress as () => void)();
    });
    expect(second).toHaveBeenCalledWith(LONG_LINE);
    expect(first).not.toHaveBeenCalled();
  });
});
