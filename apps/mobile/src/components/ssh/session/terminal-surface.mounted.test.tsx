import { createElement, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type TerminalViewHandle } from '../../../../modules/kilo-ssh/src';
import { type AppLockStatus, AppUnlockStatusContext } from '@/lib/app-unlock-status-context';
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
    clipboard: vi.fn<() => Promise<string>>(),
    pasteToShell: vi.fn<(terminal: unknown, text: string) => Promise<void>>(),
    blurShell: vi.fn<(terminal: unknown) => Promise<void>>(),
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
  const terminalRef = useRef<TerminalViewHandle | null>(null);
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

function harness(appLockStatus: AppLockStatus) {
  return createElement(
    AppUnlockStatusContext.Provider,
    { value: appLockStatus },
    createElement(Harness, null)
  );
}

async function mount(appLockStatus: AppLockStatus = 'unlocked'): Promise<ReactTestRenderer> {
  const held: { current?: ReactTestRenderer } = {};
  await act(() => {
    held.current = TestRenderer.create(harness(appLockStatus));
  });
  const renderer = held.current;
  if (renderer === undefined) {
    throw new Error('Harness did not mount');
  }
  mounted.current = renderer;
  return renderer;
}

function setLockStatus(renderer: ReactTestRenderer, appLockStatus: AppLockStatus) {
  act(() => {
    renderer.update(harness(appLockStatus));
  });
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
  state.clipboard.mockReset();
  state.pasteToShell.mockReset();
  state.pasteToShell.mockResolvedValue(undefined);
  state.blurShell.mockReset();
  state.blurShell.mockResolvedValue(undefined);
});

afterEach(() => {
  mounted.current?.unmount();
  mounted.current = undefined;
});

describe('terminal app lock focus', () => {
  it.each(['locked', 'preference-loading'] as const)(
    'does not autofocus and blurs the native shell while %s',
    async status => {
      const renderer = await mount(status);

      const terminal = renderer.root.findByType('TerminalView');
      expect(terminal.props.autoFocus).toBe(false);
      expect(state.blurShell).toHaveBeenCalledWith(state.terminal);
    }
  );

  it('keeps autofocus and leaves focus alone while unlocked', async () => {
    const renderer = await mount('unlocked');

    const terminal = renderer.root.findByType('TerminalView');
    expect(terminal.props.autoFocus).toBe(true);
    expect(state.blurShell).not.toHaveBeenCalled();
  });

  it('grants autofocus once the lock preference resolves unlocked', async () => {
    const renderer = await mount('preference-loading');
    expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(false);

    setLockStatus(renderer, 'unlocked');

    expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(true);
  });

  it('blurs the terminal when the app locks and does not grant autofocus again on unlock', async () => {
    const renderer = await mount('unlocked');
    expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(true);
    state.blurShell.mockClear();

    setLockStatus(renderer, 'locked');

    expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(false);
    expect(state.blurShell).toHaveBeenCalledWith(state.terminal);

    state.blurShell.mockClear();
    setLockStatus(renderer, 'unlocked');

    expect(renderer.root.findByType('TerminalView').props.autoFocus).toBe(false);
    expect(state.blurShell).not.toHaveBeenCalled();
  });
});

describe('terminal native paste request', () => {
  it('pastes a single-line clipboard text immediately without opening the confirmation sheet', async () => {
    const renderer = await mount();

    await requestPaste(renderer, 'echo hello');

    expect(state.pasteToShell).toHaveBeenCalledOnce();
    expect(state.pasteToShell).toHaveBeenCalledWith(state.terminal, 'echo hello');
    expect(sheet(renderer)).toBeUndefined();
  });

  it('pastes tabs and printable Unicode without prompting', async () => {
    const renderer = await mount();

    await requestPaste(renderer, 'echo\tπ 😀');

    expect(state.pasteToShell).toHaveBeenCalledOnce();
    expect(state.pasteToShell).toHaveBeenCalledWith(state.terminal, 'echo\tπ 😀');
    expect(sheet(renderer)).toBeUndefined();
  });

  it.each([
    ['line feed', 'echo one\necho two'],
    ['carriage return', 'echo hello\r'],
    ['carriage return and line feed', 'echo one\r\necho two'],
    ['ctrl-o', 'echo hi\u000F'],
    ['escape', '\u001B[31mecho hi'],
    ['del', 'echo hi\u007F'],
    ['c1 control', 'echo hi\u0085'],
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
