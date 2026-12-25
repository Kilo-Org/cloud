import { expect, it, vi } from 'vitest';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { FilesBody } from './files-body';
import { type SshSession } from '@/lib/ssh/session/types';
const state = vi.hoisted(() => ({ ready: false }));
const list = vi.hoisted(() => ({
  props: [] as { keyExtractor?: unknown; renderItem?: unknown }[],
}));
vi.mock('@/lib/ssh/session/use-sessions', () => ({ useSshSessionsRehydrated: () => state.ready }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: { keyExtractor?: unknown; renderItem?: unknown }) => {
    list.props.push(props);
    return null;
  },
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ssh/files/file-row', () => ({ FileRow: 'FileRow' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ FolderOpen: 'FolderOpen' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
it('keeps list render props stable when only refreshing changes', () => {
  state.ready = true;
  list.props.length = 0;
  const entries = [
    { name: 'notes.txt', kind: 'file' as const, size: 12, modifiedUnix: null, permissions: null },
  ];
  const handlers = {
    onRefresh: vi.fn<() => void>(),
    onRetry: vi.fn<() => void>(),
    onUpload: vi.fn<() => void>(),
    onOpen: vi.fn<() => void>(),
    onLongPress: vi.fn<() => void>(),
    onBackToHosts: vi.fn<() => void>(),
  };
  const session: SshSession = {
    id: 'session',
    hostId: 'host',
    label: 'Host',
    target: 'user@host',
    startedAt: 0,
    phase: { kind: 'connected' },
    shellId: null,
    nativeSessionId: 'connection',
    pendingCommand: null,
  };
  const render = (refreshing: boolean) => (
    <FilesBody
      session={session}
      connectionId="connection"
      phase={{ kind: 'ready' }}
      entries={entries}
      loading={false}
      refreshing={refreshing}
      {...handlers}
    />
  );
  const holder: { mounted?: ReactTestRenderer } = {};
  act(() => {
    holder.mounted = TestRenderer.create(render(false));
  });
  const mounted = holder.mounted;
  if (!mounted) {
    throw new Error('Files body did not mount');
  }
  const first = list.props.at(-1);
  if (first === undefined) {
    throw new Error('list did not render');
  }
  act(() => {
    mounted.update(render(true));
  });
  const second = list.props.at(-1);
  if (second === undefined) {
    throw new Error('list did not rerender');
  }
  expect(second.keyExtractor).toBe(first.keyExtractor);
  expect(second.renderItem).toBe(first.renderItem);
  act(() => {
    mounted.unmount();
  });
  state.ready = false;
});

it('waits for rehydration before declaring a missing session closed', () => {
  const holder: { mounted?: ReactTestRenderer } = {};
  const render = () => (
    <FilesBody
      session={null}
      connectionId={null}
      phase={{ kind: 'waiting' }}
      entries={[]}
      loading={false}
      refreshing={false}
      onRefresh={vi.fn<() => void>()}
      onRetry={vi.fn<() => void>()}
      onUpload={vi.fn<() => void>()}
      onOpen={vi.fn<() => void>()}
      onLongPress={vi.fn<() => void>()}
      onBackToHosts={vi.fn<() => void>()}
    />
  );
  act(() => {
    holder.mounted = TestRenderer.create(render());
  });
  const mounted = holder.mounted;
  if (!mounted) {
    throw new Error('Files body did not mount');
  }
  expect(JSON.stringify(mounted.toJSON())).not.toContain('ssh.session.closedTitle');
  expect(JSON.stringify(mounted.toJSON())).toContain('Skeleton');
  state.ready = true;
  act(() => {
    mounted.update(render());
  });
  expect(mounted.root.findByProps({ title: 'ssh.session.closedTitle' })).toBeDefined();
  act(() => {
    mounted.unmount();
  });
});
