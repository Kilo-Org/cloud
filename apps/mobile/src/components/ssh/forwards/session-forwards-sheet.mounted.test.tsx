import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshForward } from '@/lib/ssh/forwards';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SessionForwardsSheet } from './session-forwards-sheet';

const state = vi.hoisted(() => ({
  useSshForwards: vi.fn(),
  useForwardStatuses: vi.fn(),
  startForward: vi.fn(),
  stopForward: vi.fn(),
  push: vi.fn(),
}));

vi.mock('expo-router', () => ({ useRouter: () => ({ push: state.push }) }));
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
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
    visible ? createElement('Sheet', null, children) : null,
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({
  Globe: 'Globe',
  Plug: 'Plug',
  Square: 'Square',
}));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000' }),
}));
vi.mock('@/lib/ssh/forwards', () => ({
  forwardLabel: (forward: SshForward) => forward.label ?? 'forward',
}));
vi.mock('@/lib/ssh/forwards-runtime', () => ({
  isHttpForward: () => false,
  localForwardUrl: () => 'https://example.test',
  startForward: state.startForward,
  stopForward: state.stopForward,
}));
vi.mock('@/lib/ssh/routes', () => ({ sshHostPath: (hostId: string) => `/ssh/host/${hostId}` }));
vi.mock('@/lib/ssh/use-forwards', () => ({
  useSshForwards: state.useSshForwards,
  useForwardStatuses: state.useForwardStatuses,
}));

const forward: SshForward = {
  id: 'forward-1',
  hostId: 'host-1',
  direction: 'local',
  bindHost: '127.0.0.1',
  bindPort: 8080,
  destinationHost: 'db.example.test',
  destinationPort: 5432,
  autoStart: false,
  label: 'database',
};

let mounted: ReactTestRenderer | undefined = undefined;

function tree(visible: boolean) {
  return createElement(SessionForwardsSheet, {
    visible,
    hostId: 'host-1',
    sessionId: 'session-1',
    nativeSessionId: 'native-1',
    onClose: vi.fn<() => void>(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.useSshForwards.mockReturnValue({
    data: [forward],
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  });
  state.useForwardStatuses.mockReturnValue(new Map());
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
});

describe('SessionForwardsSheet', () => {
  it('does not query forwards or subscribe to forward statuses while hidden', () => {
    act(() => {
      mounted = TestRenderer.create(tree(false));
    });
    expect(mounted).toBeDefined();
    expect(state.useSshForwards).not.toHaveBeenCalled();
    expect(state.useForwardStatuses).not.toHaveBeenCalled();

    act(() => {
      mounted?.update(tree(true));
    });
    expect(state.useSshForwards).toHaveBeenCalledExactlyOnceWith('host-1');
    expect(state.useForwardStatuses).toHaveBeenCalledExactlyOnceWith('session-1');
  });

  it('renders forwards and controls only while mounted', () => {
    act(() => {
      mounted = TestRenderer.create(tree(true));
    });
    if (mounted === undefined) {
      throw new Error('SessionForwardsSheet did not mount');
    }
    const rows = mounted.root.findAllByType('Pressable');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.props.accessibilityLabel).toBe('database');

    const action = mounted.root.findByType('IconButton');
    act(() => {
      (action.props.onPress as () => void)();
    });
    expect(state.startForward).toHaveBeenCalledExactlyOnceWith('session-1', 'native-1', forward);

    state.useForwardStatuses.mockReturnValue(
      new Map([['forward-1', { kind: 'listening', port: 8080 }]])
    );
    act(() => {
      mounted?.update(tree(true));
    });
    const stop = mounted.root.findByType('IconButton');
    act(() => {
      (stop.props.onPress as () => void)();
    });
    expect(state.stopForward).toHaveBeenCalledExactlyOnceWith('session-1', 'forward-1');
  });
});
