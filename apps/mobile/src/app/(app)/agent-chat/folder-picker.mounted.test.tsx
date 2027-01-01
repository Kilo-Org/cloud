import {
  backHandlers,
  bridge,
  bridgeGone,
  findByType,
  folderPickerSlotClear,
  listFn,
  mount,
  navigation,
  propOf,
  resetFolderPickerHarness,
  router,
  settle,
} from './__tests__/folder-picker.mounted.test-helpers';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it } from 'vitest';

describe('FolderPickerScreen body', () => {
  beforeEach(() => {
    resetFolderPickerHarness();
  });

  it('renders one FlashList in the skeleton phase, with skeleton rows as the empty content', async () => {
    // Never resolve: the listing stays in the skeleton phase for the whole mount.
    listFn.mockReturnValueOnce(new Promise(() => undefined));
    const renderer = await mount();

    expect(findByType(renderer.root, 'FlashList')).toHaveLength(1);
    expect(findByType(renderer.root, 'Skeleton')).toHaveLength(5);
    expect(findByType(renderer.root, 'EmptyState')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('replaces the list with the retryable state', async () => {
    listFn.mockResolvedValueOnce({ ok: false, reason: 'transport' });
    const renderer = await mount();

    expect(findByType(renderer.root, 'FlashList')).toHaveLength(0);
    const emptyState = findByType(renderer.root, 'EmptyState');
    expect(emptyState).toHaveLength(1);
    expect(propOf(emptyState[0], 'action')).toBeTruthy();
    expect(findByType(renderer.root, 'Skeleton')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('replaces the list with the unsupported state without a retry action', async () => {
    listFn.mockResolvedValueOnce({ ok: false, reason: 'unsupported' });
    const renderer = await mount();

    expect(findByType(renderer.root, 'FlashList')).toHaveLength(0);
    const emptyState = findByType(renderer.root, 'EmptyState');
    expect(emptyState).toHaveLength(1);
    expect(propOf(emptyState[0], 'action')).toBeUndefined();
    expect(findByType(renderer.root, 'Skeleton')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the native header mounted when a child folder is empty', async () => {
    listFn.mockResolvedValueOnce({
      ok: true,
      path: '',
      directories: [{ name: 'src', path: 'src' }],
    });
    listFn.mockResolvedValueOnce({ ok: true, path: 'src', directories: [] });
    const renderer = await mount();
    const header = findByType(renderer.root, 'SheetHeader')[0];
    const folder = findByType(renderer.root, 'Pressable')[0];
    if (!header || !folder) {
      throw new Error('Folder controls did not mount');
    }
    const group = header.parent;
    expect(group?.props.collapsable).toBe(false);
    await act(() => {
      (folder.props.onPress as () => void)();
    });
    await settle();
    expect(findByType(renderer.root, 'SheetHeader')[0]).toBe(header);
    expect(header.parent).toBe(group);
    expect(findByType(renderer.root, 'FlashList')).toHaveLength(0);
    expect(findByType(renderer.root, 'EmptyState')).toHaveLength(1);
    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(bridge.onSelect).toHaveBeenCalledWith('src');
    act(() => {
      renderer.unmount();
    });
  });

  it('replaces the list with the ready-empty state', async () => {
    listFn.mockResolvedValueOnce({ ok: true, path: '', directories: [] });
    const renderer = await mount();

    expect(findByType(renderer.root, 'FlashList')).toHaveLength(0);
    expect(findByType(renderer.root, 'EmptyState')).toHaveLength(1);
    expect(findByType(renderer.root, 'Skeleton')).toHaveLength(0);
    expect(findByType(renderer.root, 'Button')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('dismisses the expired shell from the header Cancel without reporting a pick', async () => {
    bridgeGone.gone = true;
    const renderer = await mount();

    const [expiredHeader] = renderer.root.findAll(
      node =>
        String(node.type) === 'SheetHeader' &&
        typeof node.props.onCancel === 'function' &&
        node.props.cancelLabel === undefined
    );
    if (!expiredHeader) {
      throw new Error('The expired picker shell did not mount');
    }
    const cancel = expiredHeader.props.onCancel as () => void;

    act(() => {
      cancel();
    });

    expect(router.back).toHaveBeenCalledTimes(1);
    expect(bridge.onSelect).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
    bridgeGone.gone = false;
  });

  it('confirms a launch-relative folder and lists it unchanged when reopened at it', async () => {
    // The CLI answers every `path` relative to the launch directory (`""` for
    // the launch itself), and the confirmed value is stored and reopened as-is.
    // A reopen at a confirmed child therefore lists that relative path — one
    // frame, no parent invented from a leading separator — and Done reports the
    // same string again.
    bridge.currentPath = '';
    listFn.mockResolvedValueOnce({
      ok: true,
      path: '',
      directories: [{ name: 'apps', path: 'apps' }],
    });
    listFn.mockResolvedValueOnce({ ok: true, path: 'apps', directories: [] });
    const renderer = await mount();
    const folder = findByType(renderer.root, 'Pressable')[0];
    if (!folder) {
      throw new Error('The launch folder did not mount');
    }
    await act(() => {
      (folder.props.onPress as () => void)();
    });
    await settle();
    const header = findByType(renderer.root, 'SheetHeader')[0];
    if (!header) {
      throw new Error('The picker header did not mount');
    }
    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(bridge.onSelect).toHaveBeenLastCalledWith('apps');
    act(() => {
      renderer.unmount();
    });

    bridge.currentPath = 'apps';
    listFn.mockClear();
    listFn.mockResolvedValueOnce({ ok: true, path: 'apps', directories: [] });
    const reopened = await mount();
    expect(listFn.mock.calls.map(call => call[2])).toEqual(['apps']);
    const reopenedHeader = findByType(reopened.root, 'SheetHeader')[0];
    if (!reopenedHeader) {
      throw new Error('The reopened picker header did not mount');
    }
    act(() => {
      (reopenedHeader.props.onDone as () => void)();
    });
    expect(bridge.onSelect).toHaveBeenLastCalledWith('apps');
    act(() => {
      reopened.unmount();
    });

    // The suite shares one bridge object, so later cases start at the launch.
    bridge.currentPath = '';
  });
});

describe('FolderPickerScreen hardware Back', () => {
  beforeEach(() => {
    resetFolderPickerHarness();
  });

  it('arms exactly one hardware-back listener for the mount lifetime', async () => {
    listFn.mockResolvedValueOnce({ ok: true, path: '', directories: [] });
    const renderer = await mount();

    expect(backHandlers.listeners.size).toBe(1);
    act(() => {
      renderer.unmount();
    });
    expect(backHandlers.listeners.size).toBe(0);
  });

  it('at the launch frame dismisses the route without committing a folder', async () => {
    listFn.mockResolvedValueOnce({ ok: true, path: '', directories: [] });
    const renderer = await mount();

    const results = backHandlers.press();
    expect(results).toEqual([true]);
    expect(router.back).toHaveBeenCalledTimes(1);
    expect(bridge.onSelect).not.toHaveBeenCalled();
    expect(folderPickerSlotClear).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('at a nested frame pops the drill first and keeps the sheet open', async () => {
    listFn.mockResolvedValueOnce({
      ok: true,
      path: '',
      directories: [{ name: 'src', path: 'src' }],
    });
    listFn.mockResolvedValueOnce({ ok: true, path: 'src', directories: [] });
    const renderer = await mount();
    const folder = findByType(renderer.root, 'Pressable')[0];
    if (!folder) {
      throw new Error('folder row did not mount');
    }
    const pressFolder = folder.props.onPress as () => void;
    act(() => {
      pressFolder();
    });
    await settle();

    // Back at a nested frame: consumed by the drill (sheet stays open).
    expect(backHandlers.press()).toEqual([true]);
    expect(router.back).not.toHaveBeenCalled();
    await settle();
    // The drill restored the parent listing: the launch frame's rows are back.
    expect(findByType(renderer.root, 'FlashList')).toHaveLength(1);

    // A second Back at the launch frame dismisses the route.
    expect(backHandlers.press()).toEqual([true]);
    expect(router.back).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('pops one level per rapid Back press and restores the launch listing', async () => {
    listFn.mockImplementation((_connection, _connectionId, requestedPath) => {
      if (requestedPath === 'src') {
        return Promise.resolve({
          ok: true,
          path: 'src',
          directories: [{ name: 'server', path: 'src/server' }],
        });
      }
      if (requestedPath === 'src/server') {
        return Promise.resolve({ ok: true, path: 'src/server', directories: [] });
      }
      return Promise.resolve({
        ok: true,
        path: '',
        directories: [{ name: 'src', path: 'src' }],
      });
    });
    const renderer = await mount();
    const first = findByType(renderer.root, 'Pressable')[0];
    if (!first) {
      throw new Error('folder row did not mount');
    }
    act(() => {
      (first.props.onPress as () => void)();
    });
    await settle();
    const second = findByType(renderer.root, 'Pressable')[0];
    if (!second) {
      throw new Error('child folder row did not mount');
    }
    act(() => {
      (second.props.onPress as () => void)();
    });
    await settle();

    // Two Back presses before a render must pop both levels: src/server ->
    // src -> ''. The second press must not reuse the stale parent path.
    act(() => {
      expect(backHandlers.press()).toEqual([true]);
      expect(backHandlers.press()).toEqual([true]);
    });
    await settle();

    expect(findByType(renderer.root, 'Skeleton')).toHaveLength(0);
    expect(findByType(renderer.root, 'Pressable')).toHaveLength(1);
    const header = findByType(renderer.root, 'SheetHeader')[0];
    if (!header) {
      throw new Error('picker header did not mount');
    }
    expect(propOf(header, 'title')).toBe('my-project');

    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(bridge.onSelect).toHaveBeenLastCalledWith('');
    act(() => {
      renderer.unmount();
    });
  });

  it('uses Windows separators for the nested title and one-level Back', async () => {
    listFn.mockImplementation((_connection, _connectionId, requestedPath) => {
      if (requestedPath === 'src') {
        return Promise.resolve({
          ok: true,
          path: 'src',
          directories: [{ name: 'server', path: 'src\\server' }],
        });
      }
      if (requestedPath === 'src\\server') {
        return Promise.resolve({ ok: true, path: 'src\\server', directories: [] });
      }
      return Promise.resolve({ ok: true, path: '', directories: [] });
    });
    bridge.currentPath = 'src\\server';
    const renderer = await mount();

    const header = findByType(renderer.root, 'SheetHeader')[0];
    if (!header) {
      throw new Error('The nested picker header did not mount');
    }
    expect(propOf(header, 'title')).toBe('server');

    expect(backHandlers.press()).toEqual([true]);
    await settle();
    expect(listFn.mock.calls.at(-1)?.[2]).toBe('src');
    expect(propOf(findByType(renderer.root, 'SheetHeader')[0], 'title')).toBe('src');

    expect(backHandlers.press()).toEqual([true]);
    await settle();
    expect(listFn.mock.calls.at(-1)?.[2]).toBeUndefined();
    act(() => {
      renderer.unmount();
    });
  });

  it('ignores hardware Back while the route is not focused', async () => {
    listFn.mockResolvedValueOnce({ ok: true, path: '', directories: [] });
    const renderer = await mount();
    navigation.state.focused = false;

    const results = backHandlers.press();
    expect(results).toEqual([false]);
    expect(router.back).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });
});
