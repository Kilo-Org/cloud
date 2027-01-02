/* eslint-disable max-lines -- the full FlashList and screen hook harness stays inline so the virtualization and memoization contract reads as one screen */

import { createElement, Fragment, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { type SshKnownHost } from '@/lib/ssh/known-hosts';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshKnownHostsScreen } from './known-hosts-screen';

const WINDOW = 4;

const state = vi.hoisted(() => ({
  knownHosts: {
    data: [] as SshKnownHost[],
    isPending: false,
    isError: false,
    error: null as unknown,
    isFetching: false,
    refetch: vi.fn(),
  },
  removePending: false,
  removeMutate: vi.fn(),
  toastError: vi.fn(),
  formatDateCalls: 0,
  pressableRenders: new Map<string, number>(),
  confirm: vi.fn(),
  translate: (key: string, options?: { pattern?: string }) => {
    const value = options?.pattern;
    return value === undefined ? key : `${key}:${value}`;
  },
}));

function knownHost(id: string, pattern = `${id}.example.test`): SshKnownHost {
  return {
    id,
    hostPattern: pattern,
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: `key-${id}`,
    fingerprintSha256: `SHA256:${id}`,
    addedAt: 1_700_000_000_000,
  };
}

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: {
    data: readonly SshKnownHost[];
    renderItem: (info: { item: SshKnownHost | undefined; index: number }) => ReactNode;
    keyExtractor?: (item: SshKnownHost | undefined, index: number) => string;
  }) => {
    // Mount only the visible window, like the real list's viewport.
    const rows = props.data
      .slice(0, WINDOW)
      .map((item, index) =>
        createElement(
          Fragment,
          { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) },
          props.renderItem({ item, index })
        )
      );
    return createElement('FlashList', props, ...rows);
  },
}));
vi.mock('react-native', () => ({
  Pressable: (props: Record<string, unknown>) => {
    const rawLabel = props.accessibilityLabel;
    const label = typeof rawLabel === 'string' ? rawLabel : '';
    state.pressableRenders.set(label, (state.pressableRenders.get(label) ?? 0) + 1);
    return createElement('Pressable', props, props.children as ReactNode);
  },
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: state.translate, i18n: { language: 'en' } }),
}));
vi.mock('sonner-native', () => ({ toast: { error: state.toastError } }));
vi.mock('@/lib/ssh/use-ssh', () => ({
  useSshKnownHosts: () => state.knownHosts,
  useSshKnownHostMutations: () => ({
    remove: { mutate: state.removeMutate, isPending: state.removePending },
  }),
}));
vi.mock('@/lib/format', () => ({
  formatDate: (value: number, locale: string) => {
    state.formatDateCalls += 1;
    return `${locale}:${value}`;
  },
}));
vi.mock('@/lib/utils', () => ({ parseTimestamp: (value: number) => value }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#999999' }),
}));
vi.mock('@/lib/screen-insets', () => ({
  useDetailScreenBottomPadding: () => 32,
  useSideInsetStyle: () => ({ paddingLeft: 47, paddingRight: 8 }),
}));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ssh/ssh-storage-error', () => ({ SshStorageError: 'SshStorageError' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: Record<string, unknown>) => createElement('EmptyState', props),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm, dialog: null }),
}));
vi.mock('@/components/ui/icons', () => ({ KeyRound: 'KeyRound', Trash2: 'Trash2' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icon-button', () => ({
  IconButton: (props: Record<string, unknown>) => {
    const rawLabel = props.accessibilityLabel;
    const label = typeof rawLabel === 'string' ? rawLabel : '';
    state.pressableRenders.set(label, (state.pressableRenders.get(label) ?? 0) + 1);
    return createElement('IconButton', props, props.children as ReactNode);
  },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  state.knownHosts = {
    data: [],
    isPending: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  };
  state.removePending = false;
  state.removeMutate.mockReset();
  state.toastError.mockReset();
  state.formatDateCalls = 0;
  state.pressableRenders.clear();
  state.confirm.mockReset();
});

function renderScreen(): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(<SshKnownHostsScreen />);
  });
  if (mounted === null) {
    throw new Error('Screen did not mount');
  }
  return mounted;
}

function deleteButton(renderer: ReactTestRenderer, pattern: string) {
  return renderer.root.find(
    node =>
      String(node.type) === 'IconButton' &&
      node.props.accessibilityLabel === `ssh.knownHosts.deleteLabel:${pattern}`
  );
}

function renderCount(pattern: string): number {
  return state.pressableRenders.get(`ssh.knownHosts.deleteLabel:${pattern}`) ?? 0;
}

it('virtualizes known hosts and only mounts and formats the visible window', () => {
  const entries = Array.from({ length: 40 }, (_, index) => knownHost(`k${index}`));
  state.knownHosts.data = entries;
  const renderer = renderScreen();

  const list = renderer.root.findByType('FlashList');
  const props = list.props as {
    data: readonly SshKnownHost[];
    keyExtractor: (item: SshKnownHost | undefined, index: number) => string;
    renderItem: (info: { item: SshKnownHost | undefined; index: number }) => ReactNode;
    contentContainerStyle: { paddingTop: number; paddingBottom: number };
    showsVerticalScrollIndicator: boolean;
  };
  expect(props.data).toBe(entries);
  const keyExtractor = props.keyExtractor;
  expect(keyExtractor(entries[0] as SshKnownHost, 0)).toBe('k0');
  expect(keyExtractor(entries[39] as SshKnownHost, 39)).toBe('k39');
  expect(keyExtractor(undefined, 2)).toBe('2');
  expect(props.renderItem({ item: undefined, index: 0 })).toBeNull();
  expect(props.contentContainerStyle).toEqual({ paddingTop: 14, paddingBottom: 32 });
  expect(props.showsVerticalScrollIndicator).toBe(false);
  expect(renderer.root.findAllByType('DetailScreenScrollView')).toHaveLength(0);
  const insetWrapper = renderer.root.findAllByType('View').find(node => {
    const style = node.props.style as { paddingLeft?: number; paddingRight?: number } | undefined;
    return style?.paddingLeft === 47 && style.paddingRight === 8;
  });
  expect(insetWrapper?.props.className).toBe('flex-1');

  // Only the window mounts and formats; the far rows are never touched.
  expect(state.formatDateCalls).toBe(WINDOW);
  expect(renderCount('k0.example.test')).toBeGreaterThan(0);
  expect(renderCount('k39.example.test')).toBe(0);
  const listRenderItem = props.renderItem;
  const mountedZero = renderCount('k0.example.test');
  const callsBefore = state.formatDateCalls;

  // An unrelated parent re-render leaves memoized rows untouched.
  state.knownHosts = { ...state.knownHosts };
  act(() => {
    renderer.update(<SshKnownHostsScreen />);
  });
  expect((renderer.root.findByType('FlashList').props as { renderItem: unknown }).renderItem).toBe(
    listRenderItem
  );
  expect(renderCount('k0.example.test')).toBe(mountedZero);
  expect(state.formatDateCalls).toBe(callsBefore);

  // A pending-removal flip re-renders mounted rows only, not all stored hosts.
  state.removePending = true;
  act(() => {
    renderer.update(<SshKnownHostsScreen />);
  });
  expect(state.formatDateCalls).toBe(callsBefore + WINDOW);
  expect(state.formatDateCalls).toBeLessThan(entries.length);
  expect(deleteButton(renderer, 'k0.example.test').props.disabled).toBe(true);
  expect(renderCount('k39.example.test')).toBe(0);
});

it('confirms and removes a host, disabling rows while the removal is pending', () => {
  state.knownHosts.data = [knownHost('k1', '[host.example.test]:2222')];
  const renderer = renderScreen();

  act(() => {
    (deleteButton(renderer, '[host.example.test]:2222').props.onPress as () => void)();
  });
  expect(state.confirm).toHaveBeenCalledTimes(1);
  const options = state.confirm.mock.calls[0]?.[0] as {
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => void;
  };
  expect(options.title).toBe('ssh.knownHosts.deleteTitle:[host.example.test]:2222');
  expect(options.message).toBe('ssh.knownHosts.deleteMessage');
  expect(options.confirmLabel).toBe('common.remove');
  expect(deleteButton(renderer, '[host.example.test]:2222').props.disabled).toBe(false);

  act(() => {
    options.onConfirm();
  });
  expect(state.removeMutate).toHaveBeenCalledTimes(1);
  const [id, callbacks] = state.removeMutate.mock.calls[0] as [string, { onError: () => void }];
  expect(id).toBe('k1');
  act(() => {
    callbacks.onError();
  });
  expect(state.toastError).toHaveBeenCalledWith('ssh.knownHosts.deleteFailed');

  state.removePending = true;
  act(() => {
    renderer.update(<SshKnownHostsScreen />);
  });
  expect(deleteButton(renderer, '[host.example.test]:2222').props.disabled).toBe(true);
});

it('keeps loading, storage error and empty states outside the list', () => {
  state.knownHosts.isPending = true;
  let renderer = renderScreen();
  expect(renderer.root.findAllByType('Skeleton')).toHaveLength(3);
  expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);

  act(() => {
    mounted?.unmount();
  });
  state.knownHosts.isPending = false;
  state.knownHosts.isError = true;
  renderer = renderScreen();
  expect(renderer.root.findAllByType('SshStorageError')).toHaveLength(1);
  expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);

  act(() => {
    mounted?.unmount();
  });
  state.knownHosts.isError = false;
  renderer = renderScreen();
  expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);
  expect(renderer.root.findByType('EmptyState').props.title).toBe('ssh.knownHosts.emptyTitle');
});
