import { type ReactNode, type Ref } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { BreadcrumbBar } from './breadcrumb-bar';
import { SshFilesScreen } from './files-screen';
import { fakeFs } from '@/lib/ssh/files/fake-file-system.test-helpers';
import { shareLocalFile } from '@/lib/share-remote-file';
import { downloadedFileUri, type SshTransfer } from '@/lib/ssh/files/transfers';
import { clearAllTransfers, publishTransfers, transfers } from '@/lib/ssh/files/transfers-state';
import { __resetTempFileRegistryForTests, isTempFileRegistered } from '@/lib/temp-file-registry';

const state = vi.hoisted(() => {
  const entries: never[] = [];
  const browser = {
    phase: { kind: 'ready' as const },
    path: '/home/user',
    entries,
    loading: false,
    refreshing: false,
    sftpId: 'channel',
    open: vi.fn(),
    refresh: vi.fn(),
  };
  const actions = {
    preview: null,
    busy: false,
    closePreview: vi.fn(),
    retryPreview: vi.fn(),
    showPreview: vi.fn(),
    openEntry: vi.fn(),
    openPreview: vi.fn(),
    sharePreview: vi.fn(),
    shareFile: vi.fn(),
    pick: vi.fn(),
    renameEntry: vi.fn(),
    createFolder: vi.fn(),
    confirmDelete: vi.fn(),
  };
  return {
    scrollToEnd: vi.fn(),
    headerRenders: 0,
    bodyRenders: 0,
    trayRenders: 0,
    onShare: null as null | ((transfer: SshTransfer) => void),
    onPreviewShare: null as null | (() => void),
    replace: vi.fn(),
    browser,
    actions,
    session: {
      id: 'session',
      hostId: 'host',
      label: 'Host',
      target: 'user@host',
      startedAt: 0,
      phase: { kind: 'connected' },
      shellId: null,
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('react-native', async () => {
  const React = await import('react');
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    View: 'View',
    Pressable: 'Pressable',
    ScrollView: React.forwardRef(function MockScrollView(
      props: { children?: ReactNode },
      ref: Ref<{ scrollToEnd: (options: { animated: boolean }) => void }>
    ) {
      React.useImperativeHandle(ref, () => ({ scrollToEnd: state.scrollToEnd }));
      return React.createElement('ScrollView', null, props.children);
    }),
  };
});
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('expo-file-system', async () => {
  const { fakeFs: fake } = await import('@/lib/ssh/files/fake-file-system.test-helpers');
  return { Directory: fake.Directory, File: fake.File, Paths: fake.Paths };
});
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: () => null }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: () => null }));
vi.mock('@/components/ui/icons', () => ({ ArrowUp: () => null }));
vi.mock('@/lib/utils', () => ({
  cn: (...values: (string | false | null | undefined)[]) => values.filter(Boolean).join(' '),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000' }),
}));
vi.mock('@/lib/share-remote-file', () => ({
  shareLocalFile: vi.fn(),
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => `${id}-${filename}`,
}));
vi.mock('@/lib/intl-cache', () => ({
  collator: () => ({ compare: (left: string, right: string) => left.localeCompare(right) }),
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => state.replace,
}));
vi.mock('@/lib/ssh/session/use-sessions', () => ({
  useSshSession: () => state.session,
}));
vi.mock('@/lib/ssh/files/use-sftp-browser', () => ({
  useSftpBrowser: () => state.browser,
}));
vi.mock('@/lib/ssh/files/transfers', () => ({
  cancelTransfer: vi.fn(),
  clearFinishedTransfers: vi.fn(),
  downloadedFileUri: vi.fn(() => null),
  insertFixtureTransfers: vi.fn(),
  retryTransfer: vi.fn(),
}));
vi.mock('@/lib/ssh/files/use-file-actions', async () => {
  const React = await import('react');
  const { sessionTransfersSnapshot, subscribeSessionTransfers } =
    await import('@/lib/ssh/files/transfers-state');
  return {
    useFileActions: () => state.actions,
    useSessionTransfers: (sessionId: string) => {
      const subscribe = React.useCallback(
        (listener: () => void) => subscribeSessionTransfers(sessionId, listener),
        [sessionId]
      );
      const getSnapshot = React.useCallback(() => sessionTransfersSnapshot(sessionId), [sessionId]);
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    },
  };
});
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/components/ssh/files/files-header', () => ({
  FilesHeader: () => {
    state.headerRenders += 1;
    return null;
  },
}));
vi.mock('@/components/ssh/files/files-body', () => ({
  FilesBody: () => {
    state.bodyRenders += 1;
    return null;
  },
}));
vi.mock('@/components/ssh/files/transfers-tray', () => ({
  TransfersTray: ({ onShare }: { onShare: (transfer: SshTransfer) => void }) => {
    state.onShare = onShare;
    state.trayRenders += 1;
    return null;
  },
}));
vi.mock('@/components/ssh/files/files-surfaces', () => ({
  FilesSurfaces: ({ onPreviewShare }: { onPreviewShare: () => void }) => {
    state.onPreviewShare = onPreviewShare;
    return null;
  },
}));

afterEach(() => {
  act(() => {
    clearAllTransfers();
  });
  state.scrollToEnd.mockClear();
  state.headerRenders = 0;
  state.bodyRenders = 0;
  state.trayRenders = 0;
  state.onShare = null;
  state.onPreviewShare = null;
  __resetTempFileRegistryForTests();
  fakeFs.reset();
  vi.clearAllMocks();
});

it('scrolls the breadcrumb bar only when the current path changes', () => {
  const onOpen = vi.fn<() => void>();
  const trail = [
    { label: '/', path: '/' },
    { label: 'home', path: '/home' },
  ];
  const holder: { mounted?: ReactTestRenderer } = {};
  act(() => {
    holder.mounted = TestRenderer.create(<BreadcrumbBar trail={trail} onOpen={onOpen} />);
  });
  const mounted = holder.mounted;
  if (!mounted) {
    throw new Error('breadcrumb bar did not mount');
  }
  expect(state.scrollToEnd).toHaveBeenCalledTimes(1);

  act(() => {
    mounted.update(<BreadcrumbBar trail={[...trail]} onOpen={onOpen} />);
  });
  expect(state.scrollToEnd).toHaveBeenCalledTimes(1);

  act(() => {
    mounted.update(
      <BreadcrumbBar trail={[...trail, { label: 'user', path: '/home/user' }]} onOpen={onOpen} />
    );
  });
  expect(state.scrollToEnd).toHaveBeenCalledTimes(2);

  act(() => {
    mounted.unmount();
  });
});

it('isolates transfer progress updates from the files screen and file list', () => {
  const holder: { mounted?: ReactTestRenderer } = {};
  act(() => {
    holder.mounted = TestRenderer.create(<SshFilesScreen sessionId="session" />);
  });
  const mounted = holder.mounted;
  if (!mounted) {
    throw new Error('files screen did not mount');
  }
  const headerRenders = state.headerRenders;
  const bodyRenders = state.bodyRenders;
  const trayRenders = state.trayRenders;
  const scrollCalls = state.scrollToEnd.mock.calls.length;
  expect(headerRenders).toBeGreaterThan(0);
  expect(bodyRenders).toBeGreaterThan(0);

  act(() => {
    transfers.set('transfer-progress', {
      transfer: {
        id: 'transfer-progress',
        sessionId: 'session',
        kind: 'download',
        name: 'archive.tar.gz',
        remotePath: '/home/user/archive.tar.gz',
        bytes: 40,
        total: 100,
        status: 'active',
        code: null,
      },
      target: { sftpId: 'channel', localUri: 'file:///cache/archive.tar.gz' },
      controller: null,
    });
    publishTransfers();
  });

  expect(state.headerRenders).toBe(headerRenders);
  expect(state.bodyRenders).toBe(bodyRenders);
  expect(state.scrollToEnd.mock.calls.length).toBe(scrollCalls);
  expect(state.trayRenders).toBeGreaterThan(trayRenders);

  act(() => {
    mounted.unmount();
  });
});

it('does not notify a session tray when another session progresses', () => {
  const holder: { mounted?: ReactTestRenderer } = {};
  act(() => {
    holder.mounted = TestRenderer.create(<SshFilesScreen sessionId="other" />);
  });
  const mounted = holder.mounted;
  if (!mounted) {
    throw new Error('files screen did not mount');
  }
  const trayRenders = state.trayRenders;

  act(() => {
    transfers.set('other-session-progress', {
      transfer: {
        id: 'other-session-progress',
        sessionId: 'session',
        kind: 'download',
        name: 'archive.tar.gz',
        remotePath: '/home/user/archive.tar.gz',
        bytes: 40,
        total: 100,
        status: 'active',
        code: null,
      },
      target: { sftpId: 'channel', localUri: 'file:///cache/archive.tar.gz' },
      controller: null,
    });
    publishTransfers();
  });

  expect(state.trayRenders).toBe(trayRenders);

  act(() => {
    mounted.unmount();
  });
});

it('registers a shared download with the temp-file reaper before sharing', async () => {
  const uri = 'file:///cache/ssh-files/shared.txt';
  fakeFs.files.set(uri, 'downloaded');
  vi.mocked(downloadedFileUri).mockReturnValueOnce(uri);
  const holder: { mounted?: ReactTestRenderer } = {};
  act(() => {
    holder.mounted = TestRenderer.create(<SshFilesScreen sessionId="session" />);
  });
  const onShare = state.onShare;
  if (!onShare) {
    throw new Error('expected the transfers tray to receive a share handler');
  }
  await act(async () => {
    onShare({
      id: 'transfer-shared',
      sessionId: 'session',
      kind: 'download',
      name: 'shared.txt',
      remotePath: '/home/user/shared.txt',
      bytes: 10,
      total: 10,
      status: 'done',
      code: null,
    });
    await Promise.resolve();
  });
  expect(shareLocalFile).toHaveBeenCalledWith(uri);
  expect(isTempFileRegistered(uri)).toBe(true);
  holder.mounted?.unmount();
});

it('shares the cached preview instead of re-downloading the remote path', () => {
  const holder: { mounted?: ReactTestRenderer } = {};
  act(() => {
    holder.mounted = TestRenderer.create(<SshFilesScreen sessionId="session" />);
  });
  const onPreviewShare = state.onPreviewShare;
  if (!onPreviewShare) {
    throw new Error('expected the preview sheet to receive a share handler');
  }

  act(() => {
    onPreviewShare();
  });

  expect(state.actions.sharePreview).toHaveBeenCalledTimes(1);
  expect(state.actions.shareFile).not.toHaveBeenCalled();
  holder.mounted?.unmount();
});
