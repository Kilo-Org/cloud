/* eslint-disable max-lines -- the full FlashList and screen hook harness stays inline so the virtualization and memoization contract reads as one screen */

import { CLOUD_AGENT_CONNECTION_ID } from '@kilocode/app-shared/cloud-agent';
import { createElement, Fragment, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { rememberUserSessionTitle } from '@/components/agents/session-detail-rename-state';
import { __resetUserSessionTitlesForTests } from '@/components/agents/session-user-titles';
import { isolateLtrBidiText } from '@/lib/bidi';
import { type SshAuthMethod } from '@/lib/ssh/host-form';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshHostsScreen } from './hosts-screen';

type Host = {
  id: string;
  label: string;
  hostname: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  password: string | null;
  keyId: string | null;
  jumpHostId: string | null;
  tmuxAttach: boolean;
  tmuxSessionName: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
  lastConnectedAt: number | null;
};

type Sandbox = {
  id: string;
  title: string;
  connectionId: string;
  cloudAgentSessionId?: string;
  organizationId?: string | null;
};

const state = vi.hoisted(() => ({
  hosts: {
    data: [] as Host[],
    isPending: false,
    isError: false,
    error: null as unknown,
    isFetching: false,
    refetch: vi.fn(),
  },
  activeSessions: {
    data: { sessions: [] as Sandbox[] },
  },
  activeSessionsOptions: undefined as { organizationId?: string | null } | undefined,
  organization: { organizationId: null as string | null },
  pressableRenders: new Map<string, number>(),
  router: { push: vi.fn() },
  confirm: vi.fn(),
  removeMutate: vi.fn(),
  announceForAccessibility: vi.fn(),
  toastError: vi.fn(),
}));

function host(id: string, label: string, extra: Partial<Host> = {}): Host {
  return {
    id,
    label,
    hostname: `${id}.example.test`,
    port: 22,
    username: 'dev',
    authMethod: 'key',
    password: null,
    keyId: null,
    jumpHostId: null,
    tmuxAttach: false,
    tmuxSessionName: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    lastConnectedAt: null,
    ...extra,
  };
}

function sandbox(id: string, title = id): Sandbox {
  return {
    id,
    title,
    connectionId: CLOUD_AGENT_CONNECTION_ID,
    cloudAgentSessionId: `cloud-${id}`,
  };
}

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: {
    data: readonly Host[];
    renderItem: (info: { item: Host; index: number }) => ReactNode;
    keyExtractor?: (item: Host) => string;
    ListHeaderComponent?: ReactNode;
    ListEmptyComponent?: ReactNode;
  }) => {
    const rows = props.data.map((item, index) =>
      createElement(
        Fragment,
        { key: props.keyExtractor ? props.keyExtractor(item) : String(index) },
        props.renderItem({ item, index })
      )
    );
    const empty = props.data.length === 0 ? props.ListEmptyComponent : null;
    return createElement('FlashList', props, props.ListHeaderComponent, ...rows, empty);
  },
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: state.announceForAccessibility },
  Pressable: (props: Record<string, unknown>) => {
    const rawLabel = props.accessibilityLabel;
    const label = typeof rawLabel === 'string' ? rawLabel : '';
    state.pressableRenders.set(label, (state.pressableRenders.get(label) ?? 0) + 1);
    return createElement('Pressable', props, props.children as ReactNode);
  },
  View: 'View',
}));
vi.mock('expo-router', () => ({ useRouter: () => state.router }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, options?: { label?: string; title?: string }) => {
      const value = options?.label ?? options?.title;
      return value === undefined ? key : `${key}:${value}`;
    },
  }),
}));
vi.mock('sonner-native', () => ({ toast: { error: state.toastError } }));
vi.mock('@/lib/active-sessions-live', async () => {
  const shared = await import('@kilocode/app-shared/cloud-agent');
  return { CLOUD_AGENT_CONNECTION_ID: shared.CLOUD_AGENT_CONNECTION_ID };
});
vi.mock('@/lib/active-sessions-query', () => ({
  useActiveSessions: (options?: { organizationId?: string | null }) => {
    state.activeSessionsOptions = options;
    return state.activeSessions;
  },
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => state.organization,
}));
vi.mock('@/lib/ssh/use-ssh', () => ({
  useSshHosts: () => state.hosts,
  useSshHostMutations: () => ({ remove: { mutate: state.removeMutate } }),
}));
vi.mock('@/lib/ssh/session/manager', () => ({
  openSession: (item: Host) => `session-${item.id}`,
}));
vi.mock('@/lib/ssh/host-target', () => ({
  hostTarget: (item: Host) => `${item.username}@${item.hostname}:${item.port}`,
}));
vi.mock('@/lib/screen-insets', () => ({
  useDetailScreenBottomPadding: () => 32,
  useSideInsetStyle: () => ({ paddingLeft: 47, paddingRight: 8 }),
}));
vi.mock('@/lib/agent-color', () => ({ NEUTRAL_TINT: {} }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ssh/hosts-actions', () => ({ SshHostsActions: 'SshHostsActions' }));
vi.mock('@/components/ssh/ssh-storage-error', () => ({ SshStorageError: 'SshStorageError' }));
vi.mock('@/components/ssh/sandbox-list-row', () => ({
  SandboxListRow: (props: Record<string, unknown>) => createElement('SandboxListRow', props),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: Record<string, unknown>) =>
    createElement('EmptyState', props, props.action as ReactNode),
  StateAction: (props: Record<string, unknown>) => createElement('StateAction', props),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm, dialog: null }),
}));
vi.mock('@/components/ui/eyebrow', () => ({
  Eyebrow: (props: Record<string, unknown>) =>
    createElement('Eyebrow', props, props.children as ReactNode),
}));
vi.mock('@/components/ui/icons', () => ({
  Download: 'Download',
  Plus: 'Plus',
  Server: 'Server',
}));
vi.mock('@/components/ui/menu-sheet', () => ({
  MenuSheet: (props: Record<string, unknown>) => createElement('MenuSheet', props),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icon-tile', () => ({ IconTile: 'IconTile' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  __resetUserSessionTitlesForTests();
  state.hosts = {
    data: [],
    isPending: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  };
  state.activeSessions = { data: { sessions: [] } };
  state.activeSessionsOptions = undefined;
  state.organization = { organizationId: null };
  state.pressableRenders.clear();
  state.router.push.mockReset();
  state.confirm.mockReset();
  state.removeMutate.mockReset();
  state.announceForAccessibility.mockReset();
  state.toastError.mockReset();
});

function renderScreen(): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(<SshHostsScreen />);
  });
  if (mounted === null) {
    throw new Error('Screen did not mount');
  }
  return mounted;
}

function actionLabel(label: string): string {
  return `ssh.hosts.rowActions:${isolateLtrBidiText(label)}`;
}

function rowCount(label: string): number {
  return state.pressableRenders.get(actionLabel(label)) ?? 0;
}

function pressable(renderer: ReactTestRenderer, label: string) {
  return renderer.root.find(
    node =>
      String(node.type) === 'Pressable' && node.props.accessibilityLabel === actionLabel(label)
  );
}

it('virtualizes hosts and does not re-render host rows on live-session updates', () => {
  state.hosts.data = [host('h1', 'Alpha'), host('h2', 'Beta')];
  state.activeSessions = { data: { sessions: [sandbox('s1')] } };
  const renderer = renderScreen();

  const list = renderer.root.findByType('FlashList');
  expect(list.props.data).toHaveLength(2);
  expect(list.props.contentContainerStyle).toMatchObject({ paddingBottom: 32 });
  expect(list.props.ListEmptyComponent).toBeUndefined();
  const insetWrapper = renderer.root.findAllByType('View').find(node => {
    const style = node.props.style as { paddingLeft?: number; paddingRight?: number } | undefined;
    return style?.paddingLeft === 47 && style.paddingRight === 8;
  });
  expect(insetWrapper?.props.className).toBe('flex-1');
  expect(renderer.root.findAllByType('SandboxListRow')).toHaveLength(1);
  const initialAlpha = rowCount('Alpha');
  const initialBeta = rowCount('Beta');
  expect(initialAlpha).toBeGreaterThan(0);
  expect(initialBeta).toBeGreaterThan(0);

  state.activeSessions = { data: { sessions: [sandbox('s1'), sandbox('s2', 'Second')] } };
  act(() => {
    renderer.update(<SshHostsScreen />);
  });

  expect(renderer.root.findAllByType('SandboxListRow')).toHaveLength(2);
  expect(rowCount('Alpha')).toBe(initialAlpha);
  expect(rowCount('Beta')).toBe(initialBeta);
  expect(renderer.root.findByType('FlashList').props.data).toHaveLength(2);

  state.activeSessions = { data: { sessions: [sandbox('s1'), sandbox('s2'), sandbox('s3')] } };
  act(() => {
    renderer.update(<SshHostsScreen />);
  });

  expect(rowCount('Alpha')).toBe(initialAlpha);
  expect(rowCount('Beta')).toBe(initialBeta);
  expect(renderer.root.findAllByType('SandboxListRow')).toHaveLength(3);
});

it('opens a host session on tap and runs files, edit and delete from the long-press sheet', () => {
  state.hosts.data = [host('h1', 'Alpha')];
  const renderer = renderScreen();

  act(() => {
    (pressable(renderer, 'Alpha').props.onPress as () => void)();
  });
  expect(state.router.push).toHaveBeenLastCalledWith('/(app)/ssh/session/session-h1');

  act(() => {
    (pressable(renderer, 'Alpha').props.onLongPress as () => void)();
  });
  let sheet = renderer.root.findByType('MenuSheet');
  expect(sheet.props.visible).toBe(true);
  expect(sheet.props.options).toHaveLength(3);

  act(() => {
    (sheet.props.onSelect as (index: number) => void)(1);
  });
  act(() => {
    (renderer.root.findByType('MenuSheet').props.onDismiss as () => void)();
  });
  expect(state.router.push).toHaveBeenLastCalledWith('/(app)/ssh/host/h1');

  act(() => {
    (pressable(renderer, 'Alpha').props.onLongPress as () => void)();
  });
  sheet = renderer.root.findByType('MenuSheet');
  act(() => {
    (sheet.props.onSelect as (index: number) => void)(0);
  });
  act(() => {
    (renderer.root.findByType('MenuSheet').props.onDismiss as () => void)();
  });
  expect(state.router.push).toHaveBeenLastCalledWith(
    expect.objectContaining({ pathname: '/(app)/ssh/session/[session-id]/files' })
  );

  act(() => {
    (pressable(renderer, 'Alpha').props.onLongPress as () => void)();
  });
  sheet = renderer.root.findByType('MenuSheet');
  act(() => {
    (sheet.props.onSelect as (index: number) => void)(2);
  });
  act(() => {
    (renderer.root.findByType('MenuSheet').props.onDismiss as () => void)();
  });
  expect(state.confirm).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'common.deleteTitle:Alpha' })
  );
});

it('announces a failed host delete to screen readers while keeping the error toast', () => {
  state.hosts.data = [host('h1', 'Alpha')];
  const renderer = renderScreen();

  act(() => {
    (pressable(renderer, 'Alpha').props.onLongPress as () => void)();
  });
  act(() => {
    (renderer.root.findByType('MenuSheet').props.onSelect as (index: number) => void)(2);
  });
  act(() => {
    (renderer.root.findByType('MenuSheet').props.onDismiss as () => void)();
  });
  const options = state.confirm.mock.calls.at(-1)?.[0] as { onConfirm?: () => void } | undefined;
  act(() => {
    options?.onConfirm?.();
  });
  const mutationOptions = state.removeMutate.mock.calls.at(-1)?.[1] as
    | { onError?: () => void }
    | undefined;
  act(() => {
    mutationOptions?.onError?.();
  });

  expect(state.announceForAccessibility).toHaveBeenCalledWith('ssh.hosts.deleteFailed');
  expect(state.toastError).toHaveBeenCalledWith('ssh.hosts.deleteFailed', undefined);
});

it('keeps loading, storage error and fully empty states outside the list', () => {
  state.hosts.isPending = true;
  let renderer = renderScreen();
  expect(renderer.root.findAllByType('Skeleton')).toHaveLength(3);
  expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);

  act(() => {
    mounted?.unmount();
  });
  state.hosts.isPending = false;
  state.hosts.isError = true;
  renderer = renderScreen();
  expect(renderer.root.findAllByType('SshStorageError')).toHaveLength(1);
  expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);

  act(() => {
    mounted?.unmount();
  });
  state.hosts.isError = false;
  renderer = renderScreen();
  expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);
  const empty = renderer.root.findByType('EmptyState');
  expect(empty.props.title).toBe('ssh.hosts.emptyTitle');
  const emptyAction = empty.props.action as { props: { children: unknown[] } };
  expect(emptyAction.props.children).toHaveLength(2);
});

it('derives the sandbox row label and route title from namedSessionTitle', () => {
  const placeholder = 'New session - 2026-09-22T02:05:22.778Z';
  state.organization = { organizationId: 'org-1' };
  state.activeSessions = {
    data: {
      sessions: [{ ...sandbox('s1', placeholder), organizationId: 'org-1' }],
    },
  };
  const renderer = renderScreen();

  expect(state.activeSessionsOptions).toEqual({ organizationId: 'org-1' });
  let row = renderer.root.findByType('SandboxListRow');
  expect(row.props.accessibilityLabel).toBe('ssh.sandboxes.open:ssh.sandboxes.unnamed');
  act(() => {
    (row.props.onPress as () => void)();
  });
  expect(state.router.push).toHaveBeenLastCalledWith({
    pathname: '/(app)/ssh/sandbox/[session-id]',
    params: {
      'session-id': 'cloud-s1',
      title: 'ssh.sandboxes.unnamed',
      organizationId: 'org-1',
    },
  });

  state.activeSessions = {
    data: { sessions: [{ ...sandbox('s1', 'Live name'), organizationId: 'org-1' }] },
  };
  act(() => {
    renderer.update(<SshHostsScreen />);
  });
  row = renderer.root.findByType('SandboxListRow');
  expect(row.props.accessibilityLabel).toBe('ssh.sandboxes.open:Live name');

  state.activeSessions = {
    data: { sessions: [{ ...sandbox('s1', placeholder), organizationId: 'org-1' }] },
  };
  act(() => {
    rememberUserSessionTitle('s1', placeholder);
  });
  row = renderer.root.findByType('SandboxListRow');
  expect(row.props.accessibilityLabel).toBe(`ssh.sandboxes.open:${placeholder}`);
});

it('keeps live sandboxes with the empty state and mounts the list only once hosts exist', () => {
  state.activeSessions = { data: { sessions: [sandbox('s1', 'Live')] } };
  const renderer = renderScreen();

  expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);
  expect(renderer.root.findAllByType('SandboxListRow')).toHaveLength(1);
  const empty = renderer.root.findByType('EmptyState');
  expect(empty.props.placement).toBe('top');
  expect(empty.props.inset).toBe('gutter');
  const action = renderer.root.findByType('StateAction');
  act(() => {
    (action.props.onPress as () => void)();
  });
  expect(state.router.push).toHaveBeenCalledWith('/(app)/ssh/host/new');

  state.hosts.data = [host('h1', 'Alpha')];
  act(() => {
    renderer.update(<SshHostsScreen />);
  });
  const list = renderer.root.findByType('FlashList');
  expect(list.props.data).toHaveLength(1);
  expect(renderer.root.findAllByType('EmptyState')).toHaveLength(0);
  expect(renderer.root.findAllByType('SandboxListRow')).toHaveLength(1);
});
