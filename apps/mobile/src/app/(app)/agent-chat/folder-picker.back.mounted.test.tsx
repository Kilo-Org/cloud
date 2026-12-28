// Hardware Back coverage for the folder picker sheet, split from the body
// suite to stay under the per-file line limit.
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  backHandlers,
  bridge,
  findByType,
  folderPickerSlotClear,
  listFn,
  mount,
  navigation,
  resetFolderPickerHarness,
  router,
  settle,
} from './__tests__/folder-picker.mounted.test-helpers';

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
