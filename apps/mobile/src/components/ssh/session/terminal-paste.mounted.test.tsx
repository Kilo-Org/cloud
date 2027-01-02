import { createElement, type RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type TerminalViewHandle } from '../../../../modules/kilo-ssh/src';
import en from '@/i18n/locales/en.json';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { useTerminalPaste } from './terminal-paste';

const state = vi.hoisted(() => ({
  clipboard: vi.fn<() => Promise<string>>(),
  pasteToShell: vi.fn<(terminal: unknown, text: string) => Promise<void>>(),
}));

vi.mock('expo-clipboard', () => ({ getStringAsync: state.clipboard }));
vi.mock('@/components/ssh/session/terminal-input', () => ({ pasteToShell: state.pasteToShell }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ visible, children }: { visible: boolean; children?: React.ReactNode }) =>
    visible ? createElement('Sheet', { visible }, children) : null,
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

function Probe({ terminalRef }: { terminalRef: RefObject<TerminalViewHandle | null> }) {
  const terminalPaste = useTerminalPaste(terminalRef);
  return createElement(
    'Probe',
    { pasteFromClipboard: terminalPaste.pasteFromClipboard },
    terminalPaste.sheet
  );
}

const mounted: { current?: ReactTestRenderer } = {};
const terminal: TerminalViewHandle = {
  sendInput: vi.fn(),
  copySelection: vi.fn(),
  paste: vi.fn(),
  pasteFromClipboard: vi.fn(),
  scrollToBottom: vi.fn(),
  focus: vi.fn(),
  blur: vi.fn(),
};
const terminalRef: RefObject<TerminalViewHandle | null> = { current: terminal };

function pasteFromClipboard(renderer: ReactTestRenderer): () => Promise<void> {
  return renderer.root.findByType('Probe').props.pasteFromClipboard as () => Promise<void>;
}

function sheet(renderer: ReactTestRenderer): ReactTestInstance | undefined {
  return renderer.root.findAllByType('Sheet')[0];
}

function buttons(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByType('Button');
}

async function mount(): Promise<ReactTestRenderer> {
  const held: { current?: ReactTestRenderer } = {};
  await act(() => {
    held.current = TestRenderer.create(createElement(Probe, { terminalRef }));
  });
  const renderer = held.current;
  if (renderer === undefined) {
    throw new Error('Probe did not mount');
  }
  mounted.current = renderer;
  return renderer;
}

async function paste(renderer: ReactTestRenderer, text: string): Promise<void> {
  state.clipboard.mockResolvedValue(text);
  await act(async () => {
    await pasteFromClipboard(renderer)();
  });
}

beforeEach(() => {
  state.clipboard.mockReset();
  state.pasteToShell.mockReset();
  state.pasteToShell.mockResolvedValue(undefined);
});

afterEach(() => {
  mounted.current?.unmount();
  mounted.current = undefined;
});

describe('useTerminalPaste', () => {
  it('pastes a single-line clipboard text immediately without opening the confirmation sheet', async () => {
    const renderer = await mount();

    await paste(renderer, 'echo hello');

    expect(state.pasteToShell).toHaveBeenCalledOnce();
    expect(state.pasteToShell).toHaveBeenCalledWith(terminal, 'echo hello');
    expect(sheet(renderer)).toBeUndefined();
  });

  it('pastes tabs and printable Unicode without prompting', async () => {
    const renderer = await mount();

    await paste(renderer, 'echo\tπ 😀');

    expect(state.pasteToShell).toHaveBeenCalledOnce();
    expect(state.pasteToShell).toHaveBeenCalledWith(terminal, 'echo\tπ 😀');
    expect(sheet(renderer)).toBeUndefined();
  });

  it('pastes printable boundary characters without prompting', async () => {
    const renderer = await mount();
    const text = ' ~\u00A0';

    await paste(renderer, text);

    expect(state.pasteToShell).toHaveBeenCalledOnce();
    expect(state.pasteToShell).toHaveBeenCalledWith(terminal, text);
    expect(sheet(renderer)).toBeUndefined();
  });

  it.each([
    ['line feed', 'echo one\necho two'],
    ['carriage return', 'echo hello\r'],
    ['carriage return and line feed', 'echo one\r\necho two'],
    ['0x00 byte', 'echo hi\u0000'],
    ['0x0f byte', 'echo hi\u000F'],
    ['0x1b byte', '\u001B[31mecho hi'],
    ['0x1f byte', 'echo hi\u001F'],
    ['0x7f byte', 'echo hi\u007F'],
    ['0x85 byte', 'echo hi\u0085'],
    ['0x9f byte', 'echo hi\u009F'],
  ])('holds clipboard text with a %s behind the confirmation sheet', async (_label, text) => {
    const renderer = await mount();

    await paste(renderer, text);

    expect(state.pasteToShell).not.toHaveBeenCalled();
    expect(sheet(renderer)).toBeDefined();
    expect(renderer.root.findByType('SheetHeader').props.title).toBe('ssh.session.pasteTitle');
    expect(renderer.root.findAllByType('Text')[0]?.props.children).toBe(
      'ssh.session.pasteMultiLine'
    );
  });

  it('explains the confirmation prompt in terms that cover line breaks and control characters', () => {
    expect(en.ssh.session.pasteTitle).not.toMatch(/several lines/i);
    expect(en.ssh.session.pasteMultiLine).toMatch(/line breaks/i);
    expect(en.ssh.session.pasteMultiLine).toMatch(/control characters/i);
  });

  it('ignores an empty clipboard text', async () => {
    const renderer = await mount();

    await paste(renderer, '');

    expect(state.pasteToShell).not.toHaveBeenCalled();
    expect(sheet(renderer)).toBeUndefined();
  });

  it('dismisses the confirmation sheet without pasting when cancelled', async () => {
    const renderer = await mount();
    await paste(renderer, 'echo hello\r');
    const cancel = buttons(renderer)[0];
    if (cancel === undefined) {
      throw new Error('the confirmation sheet rendered no cancel button');
    }

    act(() => {
      (cancel.props.onPress as () => void)();
    });

    expect(state.pasteToShell).not.toHaveBeenCalled();
    expect(sheet(renderer)).toBeUndefined();
  });

  it('pastes the exact pending clipboard text once confirmed', async () => {
    const renderer = await mount();
    await paste(renderer, 'echo hello\r');
    const confirm = buttons(renderer)[1];
    if (confirm === undefined) {
      throw new Error('the confirmation sheet rendered no paste button');
    }

    act(() => {
      (confirm.props.onPress as () => void)();
    });

    expect(state.pasteToShell).toHaveBeenCalledOnce();
    expect(state.pasteToShell).toHaveBeenCalledWith(terminal, 'echo hello\r');
    expect(sheet(renderer)).toBeUndefined();
  });
});
