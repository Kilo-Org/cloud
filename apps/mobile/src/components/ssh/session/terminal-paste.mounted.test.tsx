import * as Clipboard from 'expo-clipboard';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useTerminalPaste } from '@/components/ssh/session/terminal-paste';
import { act, TestRenderer } from '@/test/renderer';

const { paste } = vi.hoisted(() => ({
  paste: vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined),
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('expo-clipboard', () => ({ getStringAsync: vi.fn() }));
vi.mock('@/components/ssh/session/terminal-input', () => ({
  pasteToShell: async (_terminal: unknown, text: string) => {
    await paste(text);
  },
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

function Screen() {
  const terminal = useTerminalPaste({ current: null });
  return createElement('Screen', { onPaste: terminal.pasteFromClipboard }, terminal.sheet);
}

let mounted: TestRenderer.ReactTestRenderer | null = null;

async function pasteClipboard(text: string): Promise<TestRenderer.ReactTestRenderer> {
  vi.mocked(Clipboard.getStringAsync).mockResolvedValue(text);
  act(() => {
    mounted = TestRenderer.create(createElement(Screen));
  });
  const renderer = mounted;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  await act(async () => {
    const screen = renderer.root.find(node => String(node.type) === 'Screen');
    await (screen.props.onPaste as () => Promise<void>)();
  });
  return renderer;
}

function sheetVisible(renderer: TestRenderer.ReactTestRenderer): unknown {
  return renderer.root.find(node => String(node.type) === 'Sheet').props.visible;
}

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  vi.clearAllMocks();
});

describe('useTerminalPaste', () => {
  it.each(['one\ntwo', 'one\r\ntwo', 'one\rtwo'])('asks before it sends %j', async text => {
    const renderer = await pasteClipboard(text);

    expect(paste).not.toHaveBeenCalled();
    expect(sheetVisible(renderer)).toBe(true);
  });

  it('sends a single line at once', async () => {
    const renderer = await pasteClipboard('ls -la');

    expect(paste).toHaveBeenCalledExactlyOnceWith('ls -la');
    expect(sheetVisible(renderer)).toBe(false);
  });
});
