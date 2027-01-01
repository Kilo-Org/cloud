import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { SshFilesScreen } from './files-screen';

type MenuOption = { label: string; destructive?: boolean };
type NameTarget = { mode: 'rename'; entryName: string } | { mode: 'create' } | null;
type SurfacesProps = {
  menuTitle?: string;
  menuOptions: readonly MenuOption[];
  menuVisible: boolean;
  onMenuSelect: (index: number) => void;
  nameDialog: NameTarget;
  onNameSubmit: (name: string) => void;
};

const state = vi.hoisted(() => {
  const actions = {
    preview: null,
    busy: false,
    closePreview: vi.fn(),
    retryPreview: vi.fn(),
    showPreview: vi.fn(),
    openEntry: vi.fn(),
    openPreview: vi.fn(),
    shareFile: vi.fn(),
    pick: vi.fn(),
    renameEntry: vi.fn(),
    createFolder: vi.fn(),
    confirmDelete: vi.fn(),
  };
  const browser = {
    phase: { kind: 'ready' as const },
    path: '/home/user' as string | null,
    entries: [] as {
      name: string;
      kind: 'file' | 'directory';
      size: number;
      modifiedUnix: number | null;
      permissions: number | null;
    }[],
    loading: false,
    refreshing: false,
    sftpId: 'channel-1' as string | null,
    open: vi.fn(),
    refresh: vi.fn(),
  };
  return {
    replace: vi.fn(),
    browser,
    actions,
    session: { nativeSessionId: 'connection-1' as string | null },
    surfaces: null as SurfacesProps | null,
    onLongPress: null as null | ((entry: (typeof browser.entries)[number]) => void),
    onNewFolder: null as null | (() => void),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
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
  insertFixtureTransfers: vi.fn(),
}));
vi.mock('@/lib/ssh/files/use-file-actions', () => ({
  useFileActions: () => state.actions,
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/components/ssh/files/files-header', () => ({
  FilesHeader: ({ onNewFolder }: { onNewFolder: () => void }) => {
    state.onNewFolder = onNewFolder;
    return null;
  },
}));
vi.mock('@/components/ssh/files/files-content', () => ({
  FilesContentView: ({
    onLongPress,
  }: {
    onLongPress: (entry: (typeof state.browser.entries)[number]) => void;
  }) => {
    state.onLongPress = onLongPress;
    return null;
  },
}));
vi.mock('@/components/ssh/files/files-surfaces', () => ({
  FilesSurfaces: (props: SurfacesProps) => {
    state.surfaces = props;
    return null;
  },
}));

function fileEntry(name: string) {
  return { name, kind: 'file' as const, size: 10, modifiedUnix: null, permissions: null };
}

function directoryEntry(name: string) {
  return { name, kind: 'directory' as const, size: 0, modifiedUnix: null, permissions: null };
}

function options(): readonly MenuOption[] {
  return state.surfaces?.menuOptions ?? [];
}

function optionIndex(label: string): number {
  const index = options().findIndex(option => option.label === label);
  if (index === -1) {
    throw new Error(`missing menu option ${label}`);
  }
  return index;
}

function resetState(): void {
  state.browser.path = '/home/user';
  state.browser.sftpId = 'channel-1';
  state.browser.entries = [];
  state.browser.open.mockReset();
  state.session.nativeSessionId = 'connection-1';
  state.surfaces = null;
  state.onLongPress = null;
  state.onNewFolder = null;
  vi.clearAllMocks();
}

function mountScreen(): ReactTestRenderer {
  const holder: { mounted?: ReactTestRenderer } = {};
  act(() => {
    holder.mounted = TestRenderer.create(<SshFilesScreen sessionId="session" />);
  });
  if (!holder.mounted) {
    throw new Error('files screen did not mount');
  }
  return holder.mounted;
}

function rerender(mounted: ReactTestRenderer): void {
  act(() => {
    mounted.update(<SshFilesScreen sessionId="session" />);
  });
}

afterEach(() => {
  resetState();
});

describe('SshFilesScreen file surfaces', () => {
  it('hides an open menu and ignores its actions when the connection changes before the browser resets', () => {
    resetState();
    state.browser.entries = [fileEntry('notes.txt')];
    const mounted = mountScreen();
    const entry = state.browser.entries[0];
    if (!entry || !state.onLongPress) {
      throw new Error('expected the file list to be interactive');
    }
    act(() => {
      state.onLongPress?.(entry);
    });
    expect(state.surfaces?.menuVisible).toBe(true);
    const deleteIndex = optionIndex('common.delete');

    state.session.nativeSessionId = 'connection-2';
    rerender(mounted);

    expect(state.surfaces?.menuVisible).toBe(false);
    expect(options()).toHaveLength(0);
    act(() => {
      state.surfaces?.onMenuSelect(deleteIndex);
    });
    expect(state.actions.confirmDelete).not.toHaveBeenCalled();

    state.browser.sftpId = 'channel-2';
    state.browser.path = '/home/user2';
    rerender(mounted);
    expect(state.surfaces?.menuVisible).toBe(false);

    state.session.nativeSessionId = 'connection-1';
    state.browser.sftpId = 'channel-1';
    state.browser.path = '/home/user';
    rerender(mounted);
    expect(state.surfaces?.menuVisible).toBe(false);
    act(() => {
      mounted.unmount();
    });
  });

  it('hides a menu after a directory change and does not reopen it when navigating back', () => {
    resetState();
    state.browser.entries = [directoryEntry('projects')];
    const mounted = mountScreen();
    const entry = state.browser.entries[0];
    if (!entry || !state.onLongPress) {
      throw new Error('expected the file list to be interactive');
    }
    act(() => {
      state.onLongPress?.(entry);
    });
    expect(state.surfaces?.menuVisible).toBe(true);

    state.browser.path = '/home/user/projects';
    rerender(mounted);
    expect(state.surfaces?.menuVisible).toBe(false);

    state.browser.path = '/home/user';
    rerender(mounted);
    expect(state.surfaces?.menuVisible).toBe(false);
    act(() => {
      mounted.unmount();
    });
  });

  it('closes stale rename and create dialogs and ignores their submissions', () => {
    resetState();
    state.browser.entries = [fileEntry('notes.txt')];
    const mounted = mountScreen();
    const entry = state.browser.entries[0];
    if (!entry || !state.onLongPress) {
      throw new Error('expected the file list to be interactive');
    }
    act(() => {
      state.onLongPress?.(entry);
    });
    act(() => {
      state.surfaces?.onMenuSelect(optionIndex('common.rename'));
    });
    expect(state.surfaces?.nameDialog).toEqual({ mode: 'rename', entryName: 'notes.txt' });

    state.browser.path = '/home/user/other';
    rerender(mounted);
    expect(state.surfaces?.nameDialog).toBeNull();
    act(() => {
      state.surfaces?.onNameSubmit('notes.txt');
    });
    expect(state.actions.renameEntry).not.toHaveBeenCalled();

    state.browser.path = '/home/user';
    rerender(mounted);
    act(() => {
      state.onNewFolder?.();
    });
    expect(state.surfaces?.nameDialog).toEqual({ mode: 'create' });

    state.browser.sftpId = 'channel-2';
    rerender(mounted);
    expect(state.surfaces?.nameDialog).toBeNull();
    act(() => {
      state.surfaces?.onNameSubmit('new-folder');
    });
    expect(state.actions.createFolder).not.toHaveBeenCalled();
    act(() => {
      mounted.unmount();
    });
  });

  it('keeps menu actions and dialog submissions working while the scope is unchanged', () => {
    resetState();
    const file = fileEntry('notes.txt');
    const folder = directoryEntry('projects');
    state.browser.entries = [file, folder];
    const mounted = mountScreen();
    if (!state.onLongPress) {
      throw new Error('expected the file list to be interactive');
    }

    act(() => {
      state.onLongPress?.(file);
    });
    expect(state.surfaces?.menuVisible).toBe(true);
    expect(options().map(option => option.label)).toEqual([
      'ssh.files.preview',
      'ssh.files.share',
      'common.rename',
      'common.delete',
    ]);
    act(() => {
      state.surfaces?.onMenuSelect(optionIndex('ssh.files.preview'));
    });
    expect(state.actions.openPreview).toHaveBeenCalledWith(file);

    act(() => {
      state.onLongPress?.(file);
    });
    act(() => {
      state.surfaces?.onMenuSelect(optionIndex('common.delete'));
    });
    expect(state.actions.confirmDelete).toHaveBeenCalledWith(file);

    act(() => {
      state.onLongPress?.(folder);
    });
    act(() => {
      state.surfaces?.onMenuSelect(optionIndex('ssh.files.openFolder'));
    });
    expect(state.browser.open).toHaveBeenCalledWith('/home/user/projects');

    act(() => {
      state.onLongPress?.(file);
    });
    act(() => {
      state.surfaces?.onMenuSelect(optionIndex('common.rename'));
    });
    expect(state.surfaces?.nameDialog).toEqual({ mode: 'rename', entryName: 'notes.txt' });
    act(() => {
      state.surfaces?.onNameSubmit('renamed.txt');
    });
    expect(state.actions.renameEntry).toHaveBeenCalledWith(file, 'renamed.txt');

    act(() => {
      state.onNewFolder?.();
    });
    expect(state.surfaces?.nameDialog).toEqual({ mode: 'create' });
    act(() => {
      state.surfaces?.onNameSubmit('new-folder');
    });
    expect(state.actions.createFolder).toHaveBeenCalledWith('new-folder');
    act(() => {
      mounted.unmount();
    });
  });

  it('refuses to open the menu or create dialog before the channel and path are ready', () => {
    resetState();
    state.browser.path = null;
    state.browser.sftpId = null;
    state.browser.entries = [fileEntry('notes.txt')];
    const mounted = mountScreen();
    const entry = state.browser.entries[0];
    if (!entry || !state.onLongPress) {
      throw new Error('expected the file list to be interactive');
    }
    act(() => {
      state.onLongPress?.(entry);
      state.onNewFolder?.();
    });
    expect(state.surfaces?.menuVisible).toBe(false);
    expect(state.surfaces?.nameDialog).toBeNull();
    act(() => {
      mounted.unmount();
    });
  });
});
