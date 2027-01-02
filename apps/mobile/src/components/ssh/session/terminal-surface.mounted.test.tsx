import { createElement, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type TerminalViewHandle } from '../../../../modules/kilo-ssh/src';
import { type AppLockStatus, AppUnlockStatusContext } from '@/lib/app-unlock-status-context';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { TerminalSurface } from './terminal-surface';

const state = vi.hoisted(() => ({
  terminal: {},
  blurShell: vi.fn<(terminal: unknown) => Promise<void>>(),
}));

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
vi.mock('@/components/ssh/session/terminal-input', () => ({
  blurShell: state.blurShell,
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: <T,>(styles: T) => styles },
}));

function Harness() {
  const terminalRef = useRef<TerminalViewHandle | null>(null);
  return createElement(TerminalSurface, {
    sourceId: 'source-1',
    fontSize: 14,
    handleRef: terminalRef,
    autoFocus: true,
  });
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

beforeEach(() => {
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
