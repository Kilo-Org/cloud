import { createElement, createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type TerminalViewHandle } from '../../../../modules/kilo-ssh/src';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { TerminalSurface } from './terminal-surface';

type UnlockStatus = 'preference-loading' | 'locked' | 'unlocked';

const unlock = vi.hoisted(() => ({ status: 'unlocked' as UnlockStatus }));
const terminal = vi.hoisted(() => ({
  blur: vi.fn(),
  paste: vi.fn(),
  sendInput: vi.fn(),
}));

vi.mock('@/lib/app-unlock-context', () => ({
  useAppUnlock: () => ({ status: unlock.status }),
}));

vi.mock('react-native', () => ({
  StyleSheet: { create: <T,>(styles: T) => styles },
}));

vi.mock('../../../../modules/kilo-ssh/src', async () => {
  const React = await import('react');
  const MockTerminalView = React.forwardRef<unknown, Record<string, unknown>>(
    function MockTerminalView(props, ref) {
      React.useImperativeHandle(ref, () => terminal);
      return React.createElement('TerminalView', props);
    }
  );
  return { TerminalView: MockTerminalView };
});

function mountTerminal(status: UnlockStatus, autoFocus = true) {
  unlock.status = status;
  const handleRef = createRef<TerminalViewHandle>();
  const element = createElement(TerminalSurface, {
    sourceId: 'shell-1',
    fontSize: 14,
    handleRef,
    autoFocus,
  });
  const holder: { current?: ReactTestRenderer } = {};
  act(() => {
    holder.current = TestRenderer.create(element);
  });
  if (!holder.current) {
    throw new Error('terminal surface did not mount');
  }
  return { element, handleRef, renderer: holder.current };
}

function terminalAutoFocus(renderer: ReactTestRenderer): unknown {
  return renderer.root.findByType('TerminalView').props.autoFocus;
}

describe('TerminalSurface behind App Lock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    unlock.status = 'unlocked';
  });

  it.each(['locked', 'preference-loading'] as const)(
    'does not auto-focus and blurs the terminal while %s',
    status => {
      const { renderer } = mountTerminal(status);

      expect(terminalAutoFocus(renderer)).toBe(false);
      expect(terminal.blur).toHaveBeenCalled();

      renderer.unmount();
    }
  );

  it('preserves the caller autoFocus when unlocked', () => {
    const { renderer } = mountTerminal('unlocked', true);

    expect(terminalAutoFocus(renderer)).toBe(true);
    expect(terminal.blur).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('blurs and drops auto-focus when the app locks while mounted', () => {
    const { handleRef, renderer } = mountTerminal('unlocked', true);
    expect(terminalAutoFocus(renderer)).toBe(true);
    terminal.blur.mockClear();

    unlock.status = 'locked';
    act(() => {
      renderer.update(
        createElement(TerminalSurface, {
          sourceId: 'shell-1',
          fontSize: 14,
          handleRef,
          autoFocus: true,
        })
      );
    });

    expect(terminalAutoFocus(renderer)).toBe(false);
    expect(terminal.blur).toHaveBeenCalled();

    renderer.unmount();
  });
});
