import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshSession } from '@/lib/ssh/session/types';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshSessionSwitcher } from './ssh-session-switcher';

const state = vi.hoisted(() => ({
  useSshSessions: vi.fn(),
  onSelect: vi.fn(),
  onNewSession: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: object) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
    visible ? createElement('Sheet', null, children) : null,
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/icons', () => ({ Check: 'Check', Plus: 'Plus' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ ROW_TARGET_CLASS: '' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ primary: '#00f', foreground: '#000' }),
}));
vi.mock('@/lib/ssh/session/phase-copy', () => ({
  sessionStateLabel: (_t: unknown, phase: SshSession['phase']) => phase.kind,
}));
vi.mock('@/lib/ssh/session/use-sessions', () => ({
  useSshSessions: state.useSshSessions,
}));
vi.mock('@/lib/utils', () => ({ cn: (...classes: string[]) => classes.join(' ') }));

function session(overrides: Partial<SshSession>): SshSession {
  return {
    id: 'session-1',
    hostId: 'host-1',
    label: 'production',
    target: 'alice@prod.example:22',
    startedAt: 1,
    phase: { kind: 'connected' },
    shellId: 'shell-1',
    nativeSessionId: 'native-1',
    pendingCommand: null,
    ...overrides,
  };
}

let mounted: ReactTestRenderer | undefined = undefined;

function tree(visible: boolean) {
  return createElement(SshSessionSwitcher, {
    visible,
    activeId: 'session-1',
    onSelect: (id: string) => {
      state.onSelect(id);
    },
    onNewSession: () => {
      state.onNewSession();
    },
    onClose: vi.fn<() => void>(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.useSshSessions.mockReturnValue([
    session({ id: 'session-1', label: 'production' }),
    session({ id: 'session-2', label: 'staging', phase: { kind: 'connecting', attempt: 1 } }),
  ]);
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
});

describe('SshSessionSwitcher', () => {
  it('does not subscribe to all sessions while hidden', () => {
    act(() => {
      mounted = TestRenderer.create(tree(false));
    });
    expect(state.useSshSessions).not.toHaveBeenCalled();

    act(() => {
      mounted?.update(tree(true));
    });
    expect(state.useSshSessions).toHaveBeenCalledTimes(1);
  });

  it('lists sessions only while mounted and keeps selection and new-session actions', () => {
    act(() => {
      mounted = TestRenderer.create(tree(true));
    });
    if (mounted === undefined) {
      throw new Error('SshSessionSwitcher did not mount');
    }
    const rows = mounted.root.findAllByType('Pressable');
    expect(rows).toHaveLength(3);
    expect(rows[0]?.props.accessibilityLabel).toBe(
      'ssh.session.switchTo {"label":"production","state":"connected"}'
    );
    expect(rows[0]?.props.accessibilityState).toEqual({ selected: true });
    expect(rows[1]?.props.accessibilityLabel).toBe(
      'ssh.session.switchTo {"label":"staging","state":"connecting"}'
    );
    expect(rows[1]?.props.accessibilityState).toEqual({ selected: false });
    expect(rows[2]?.props.accessibilityLabel).toBe('common.newSession');

    act(() => {
      (rows[1]?.props.onPress as (() => void) | undefined)?.();
    });
    expect(state.onSelect).toHaveBeenCalledExactlyOnceWith('session-2');

    act(() => {
      (rows[2]?.props.onPress as (() => void) | undefined)?.();
    });
    expect(state.onNewSession).toHaveBeenCalledTimes(1);
  });
});
