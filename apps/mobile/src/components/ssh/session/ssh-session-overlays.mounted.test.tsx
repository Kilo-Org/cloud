import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshSessionOverlays } from './ssh-session-overlays';

const state = vi.hoisted(() => ({
  useIdleNotify: vi.fn(),
  useSshForwards: vi.fn(),
  useForwardStatuses: vi.fn(),
}));

const forward = {
  id: 'forward-1',
  hostId: 'host-1',
  direction: 'local' as const,
  bindHost: '127.0.0.1',
  bindPort: 8080,
  destinationHost: 'target',
  destinationPort: 80,
  autoStart: false,
  label: 'web',
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: object) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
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
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({
  Bell: 'Bell',
  BellOff: 'BellOff',
  FolderOpen: 'FolderOpen',
  Globe: 'Globe',
  Plug: 'Plug',
  Square: 'Square',
}));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/switch', () => ({ Switch: 'Switch' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({
  ROW_TARGET_CLASS: '',
  STATE_ACTION_CLASS: '',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#666', destructive: '#f00' }),
}));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/ssh/files/error-copy', () => ({ forwardErrorMessage: () => 'error' }));
vi.mock('@/lib/ssh/forwards', () => ({
  forwardLabel: (item: { label: string | null; bindPort: number }) =>
    item.label ?? `port-${item.bindPort}`,
}));
vi.mock('@/lib/ssh/forwards-runtime', () => ({
  isHttpForward: () => true,
  localForwardUrl: (port: number) => `https://example.test:${port}`,
  startForward: vi.fn(),
  stopForward: vi.fn(),
}));
vi.mock('@/lib/ssh/use-forwards', () => ({
  useForwardStatuses: state.useForwardStatuses,
  useSshForwards: state.useSshForwards,
}));
vi.mock('@/lib/ssh/session/idle-notify', () => ({
  setIdleNotify: vi.fn(),
  useIdleNotify: state.useIdleNotify,
}));

let mounted: ReactTestRenderer | undefined = undefined;

beforeEach(() => {
  state.useIdleNotify.mockReset();
  state.useSshForwards.mockReset();
  state.useForwardStatuses.mockReset();
  state.useIdleNotify.mockReturnValue(false);
  state.useSshForwards.mockReturnValue({
    data: [forward],
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  });
  state.useForwardStatuses.mockReturnValue(new Map());
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

function tree(menuOpen: boolean, forwardsOpen: boolean): ReactElement {
  return createElement(SshSessionOverlays, {
    sessionId: 'session-1',
    hostId: 'host-1',
    nativeSessionId: 'native-1',
    shellId: 'shell-1',
    menuOpen,
    forwardsOpen,
    onMenuClose: vi.fn<() => void>(),
    onForwardsClose: vi.fn<() => void>(),
    onOpenFiles: vi.fn<() => void>(),
    onOpenForwards: vi.fn<() => void>(),
  });
}

function mount(menuOpen: boolean, forwardsOpen: boolean) {
  const held: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    held.current = TestRenderer.create(tree(menuOpen, forwardsOpen));
  });
  if (held.current === undefined) {
    throw new Error('SshSessionOverlays did not mount');
  }
  mounted = held.current;
  return mounted;
}

it('defers menu and forwards hooks while both overlays are closed', () => {
  const renderer = mount(false, false);
  expect(state.useIdleNotify).not.toHaveBeenCalled();
  expect(state.useSshForwards).not.toHaveBeenCalled();
  expect(state.useForwardStatuses).not.toHaveBeenCalled();

  act(() => {
    renderer.update(tree(false, false));
  });
  expect(state.useIdleNotify).not.toHaveBeenCalled();
  expect(state.useSshForwards).not.toHaveBeenCalled();
  expect(state.useForwardStatuses).not.toHaveBeenCalled();
});

it('mounts each sheet body only when that overlay opens', () => {
  const renderer = mount(false, false);

  act(() => {
    renderer.update(tree(true, false));
  });
  expect(state.useIdleNotify).toHaveBeenCalledTimes(1);
  expect(state.useIdleNotify).toHaveBeenCalledWith('session-1');
  expect(state.useSshForwards).not.toHaveBeenCalled();
  expect(state.useForwardStatuses).not.toHaveBeenCalled();
  expect(renderer.root.findAllByType('Switch')).toHaveLength(1);

  act(() => {
    renderer.update(tree(false, true));
  });
  expect(state.useIdleNotify).toHaveBeenCalledTimes(1);
  expect(state.useSshForwards).toHaveBeenCalledTimes(1);
  expect(state.useSshForwards).toHaveBeenCalledWith('host-1');
  expect(state.useForwardStatuses).toHaveBeenCalledTimes(1);
  expect(state.useForwardStatuses).toHaveBeenCalledWith('session-1');
  const texts = renderer.root
    .findAllByType('Text')
    .flatMap(node => node.children.filter(child => typeof child === 'string'));
  expect(texts).toContain('web');
});
