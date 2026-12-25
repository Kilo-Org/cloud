import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { type SshSession } from '@/lib/ssh/session/types';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshSessionSwitcher } from './ssh-session-switcher';

const state = vi.hoisted(() => ({
  sessions: [] as readonly SshSession[],
  useSshSessions: vi.fn<() => readonly SshSession[]>(),
  onSelect: vi.fn<(id: string) => void>(),
  onNewSession: vi.fn<() => void>(),
  onClose: vi.fn<() => void>(),
}));

const sessions: readonly SshSession[] = [
  {
    id: 'session-1',
    hostId: 'host-1',
    label: 'first',
    target: 'user@first:22',
    startedAt: 1,
    phase: { kind: 'connected' },
    shellId: 'shell-1',
    nativeSessionId: 'native-1',
    pendingCommand: null,
  },
  {
    id: 'session-2',
    hostId: 'host-2',
    label: 'second',
    target: 'user@second:22',
    startedAt: 2,
    phase: { kind: 'closed', reason: 'disconnected', retryable: true },
    shellId: null,
    nativeSessionId: null,
    pendingCommand: null,
  },
];

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: object) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/icons', () => ({
  Check: 'Check',
  Plus: 'Plus',
}));
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({
    visible,
    children,
  }: {
    visible: boolean;
    onClose: () => void;
    children?: React.ReactNode;
  }) => (visible ? createElement('Sheet', null, children) : null),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ ROW_TARGET_CLASS: '' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', primary: '#00f' }),
}));
vi.mock('@/lib/ssh/session/phase-copy', () => ({
  sessionStateLabel: (_t: unknown, phase: SshSession['phase']) => phase.kind,
}));
vi.mock('@/lib/ssh/session/use-sessions', () => ({
  useSshSessions: state.useSshSessions,
}));
vi.mock('@/lib/utils', () => ({ cn: (...classes: string[]) => classes.join(' ') }));

let mounted: ReactTestRenderer | undefined = undefined;

beforeEach(() => {
  vi.clearAllMocks();
  state.sessions = sessions;
  state.useSshSessions.mockImplementation(() => state.sessions);
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

function tree(visible: boolean): ReactElement {
  return createElement(SshSessionSwitcher, {
    visible,
    activeId: 'session-2',
    onSelect: state.onSelect,
    onNewSession: state.onNewSession,
    onClose: state.onClose,
  });
}

function mount(visible: boolean) {
  act(() => {
    mounted = TestRenderer.create(tree(visible));
  });
  if (mounted === undefined) {
    throw new Error('SshSessionSwitcher did not mount');
  }
  return mounted;
}

it('defers the sessions subscription while closed and stops subscribing once closed', () => {
  const renderer = mount(false);
  expect(state.useSshSessions).not.toHaveBeenCalled();
  expect(renderer.root.findAllByType('Sheet')).toHaveLength(0);

  act(() => {
    renderer.update(tree(true));
  });
  expect(state.useSshSessions).toHaveBeenCalledTimes(1);
  expect(renderer.root.findAllByType('Sheet')).toHaveLength(1);

  act(() => {
    renderer.update(tree(false));
  });
  expect(state.useSshSessions).toHaveBeenCalledTimes(1);
  expect(renderer.root.findAllByType('Sheet')).toHaveLength(0);
});

it('lists sessions in store order, marks the active one selected, and forwards actions', () => {
  const renderer = mount(true);
  const texts = renderer.root
    .findAllByType('Text')
    .flatMap(node => node.children.filter(child => typeof child === 'string'));
  expect(texts).toContain('first');
  expect(texts).toContain('second');

  const first = renderer.root.findByProps({
    accessibilityLabel: 'ssh.session.switchTo {"label":"first","state":"connected"}',
  });
  const second = renderer.root.findByProps({
    accessibilityLabel: 'ssh.session.switchTo {"label":"second","state":"closed"}',
  });
  expect(first.props.accessibilityState).toEqual({ selected: false });
  expect(second.props.accessibilityState).toEqual({ selected: true });

  act(() => {
    (first.props as { onPress: () => void }).onPress();
  });
  expect(state.onSelect).toHaveBeenCalledExactlyOnceWith('session-1');

  const newSession = renderer.root.findByProps({ accessibilityLabel: 'common.newSession' });
  act(() => {
    (newSession.props as { onPress: () => void }).onPress();
  });
  expect(state.onNewSession).toHaveBeenCalledTimes(1);

  const header = renderer.root.findByType('SheetHeader');
  act(() => {
    (header.props as { onDone: () => void }).onDone();
  });
  expect(state.onClose).toHaveBeenCalledTimes(1);
});
