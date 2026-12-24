import { createElement, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type TerminalViewHandle } from '../../../../modules/kilo-ssh/src';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { useTerminalPaste } from './terminal-paste';
import { TerminalSurface } from './terminal-surface';

const state = vi.hoisted(() => {
  const terminal = {
    sendInput: vi.fn(),
    copySelection: vi.fn(),
    paste: vi.fn(),
    pasteFromClipboard: vi.fn(),
    scrollToBottom: vi.fn(),
    focus: vi.fn(),
    blur: vi.fn(),
  };
  return {
    terminal,
    unlockStatus: { status: 'unlocked' as 'unlocked' | 'locked' | 'preference-loading' },
    clipboard: vi.fn<() => Promise<string>>(),
    blurShell: vi.fn<(terminal: unknown) => Promise<void>>(),
    pasteToShell: vi.fn<(terminal: unknown, text: string) => Promise<void>>(),
  };
});

vi.mock('../../../../modules/kilo-ssh/src', async () => {
  const React = await import('react');
  const TerminalView = React.forwardRef(function MockTerminalView(
    props: Record<string, unknown>,
    ref: React.Ref<unknown>
  ) {
    React.useImperativeHandle(ref, () => state.terminal, []);
    return React.createElement('TerminalView', props);
  });
  return { TerminalView };
});
vi.mock('expo-clipboard', () => ({ getStringAsync: state.clipboard }));
vi.mock('@/components/ssh/session/terminal-input', () => ({
  blurShell: state.blurShell,
  pasteToShell: state.pasteToShell,
}));
vi.mock('@/lib/app-unlock-context', () => ({
  useAppUnlock: () => ({ status: state.unlockStatus.status }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: 'View',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ visible, children }: { visible: boolean; children?: React.ReactNode }) =>
    visible ? createElement('Sheet', { visible }, children) : null,
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let requestedPaste: Promise<void> = Promise.resolve();

function Harness() {
  const terminalRef = useRef<TerminalViewHandle | null>(state.terminal);
  const paste = useTerminalPaste(terminalRef);
  return createElement(
    'Harness',
    null,
    createElement(TerminalSurface, {
      sourceId: 'source-1',
      fontSize: 14,
      handleRef: terminalRef,
      autoFocus: true,
      onPasteRequest: () => {
        requestedPaste = paste.pasteFromClipboard();
      },
    }),
    paste.sheet
  );
}

const mounted: { current?: ReactTestRenderer } = {};

async function mount(): Promise<ReactTestRenderer> {
  const held: { current?: ReactTestRenderer } = {};
  await act(() => {
    held.current = TestRenderer.create(createElement(Harness, null));
  });
  const renderer = held.current;
  if (renderer === undefined) {
    throw new Error('Harness did not mount');
  }
  mounted.current = renderer;
  return renderer;
}

function nativePasteRequest(renderer: ReactTestRenderer): () => void {
  return renderer.root.findByType('TerminalView').props.onPasteRequest as () => void;
}

function sheet(renderer: ReactTestRenderer): ReactTestInstance | undefined {
  return renderer.root.findAllByType('Sheet')[0];
}

function buttons(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByType('Button');
}

async function requestPaste(renderer: ReactTestRenderer, text: string): Promise<void> {
  state.clipboard.mockResolvedValue(text);
  await act(async () => {
    nativePasteRequest(renderer)();
    await requestedPaste;
  });
}

beforeEach(() => {
  requestedPaste = Promise.resolve();
  state.unlockStatus.status = 'unlocked';
  state.clipboard.mockReset();
  state.blurShell.mockReset();
  state.blurShell.mockResolvedValue(undefined);
  state.pasteToShell.mockReset();
  state.pasteToShell.mockResolvedValue(undefined);
});

afterEach(() => {
  mounted.current?.unmount();
  mounted.current = undefined;
});

describe('terminal native paste request', () => {
  it('pastes a single-line clipboard text immediately without opening the confirmation sheet', async () => {
    const renderer = await mount();

    await requestPaste(renderer, 'echo hello');

    expect(state.pasteToShell).toHaveBeenCalledOnce();
    expect(state.pasteToShell).toHaveBeenCalledWith(state.terminal, 'echo hello');
    expect(sheet(renderer)).toBeUndefined();
  });

  it.each([
    ['line feed', 'echo one\necho two'],
    ['carriage return', 'echo hello\r'],
    ['carriage return and line feed', 'echo one\r\necho two'],
  ])('holds clipboard text with a %s behind the confirmation sheet', async (_label, text) => {
    const renderer = await mount();

    await requestPaste(renderer, text);

    expect(state.pasteToShell).not.toHaveBeenCalled();
    expect(sheet(renderer)).toBeDefined();
  });

  it('pastes the pending clipboard text once confirmed', async () => {
    const renderer = await mount();
    await requestPaste(renderer, 'echo hello\r');
    const confirm = buttons(renderer)[1];
    if (confirm === undefined) {
      throw new Error('the confirmation sheet rendered no paste button');
    }

    act(() => {
      (confirm.props.onPress as () => void)();
    });

    expect(state.pasteToShell).toHaveBeenCalledOnce();
    expect(state.pasteToShell).toHaveBeenCalledWith(state.terminal, 'echo hello\r');
    expect(sheet(renderer)).toBeUndefined();
  });
});

describe('terminal focus behind App Lock', () => {
  it.each(['locked', 'preference-loading'] as const)(
    'keeps autoFocus off and blurs the terminal while App Lock status is %s',
    async status => {
      state.unlockStatus.status = status;

      const renderer = await mount();

      expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(false);
      expect(state.blurShell).toHaveBeenCalledWith(state.terminal);
    }
  );

  it('keeps autoFocus enabled and leaves the terminal focused when the app is unlocked', async () => {
    const renderer = await mount();

    expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(true);
    expect(state.blurShell).not.toHaveBeenCalled();
  });

  it('keeps autoFocus off at unlock after it was enabled before locking', async () => {
    const renderer = await mount();
    expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(true);

    state.unlockStatus.status = 'locked';
    await act(() => {
      renderer.update(createElement(Harness, null));
    });
    expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(false);
    expect(state.blurShell).toHaveBeenCalledWith(state.terminal);

    state.unlockStatus.status = 'unlocked';
    await act(() => {
      renderer.update(createElement(Harness, null));
    });
    expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(false);
  });
});
