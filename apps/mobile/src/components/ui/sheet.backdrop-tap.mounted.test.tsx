// iOS only: the repo-local `BottomSheet.ios` patch reports a dimmed-area tap
// instead of dismissing on its own. This suite pins the wrapper's answer: the
// report closes the sheet, a caller that wants to confirm first can refuse it, a
// sheet with the gestures off never gets the report, and one tap answers the
// caller exactly once.

import {
  mountSheet as mount,
  nativeSheet,
  resetSheetTestState,
  sheet,
  updateSheet,
} from './sheet.mounted.test-helpers';

import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const theme = vi.hoisted(() => ({ colors: { card: '#1F1F24' } }));

vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => theme.colors }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, View: 'View' }));

beforeEach(() => {
  resetSheetTestState();
});

describe('Sheet iOS backdrop tap', () => {
  it('closes the sheet when the iOS backdrop tap is reported', async () => {
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const { renderer } = await mount({ onClose, onDismiss });

    await act(async () => {
      nativeSheet.backdropTap();
      await Promise.resolve();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    // The caller's own `visible` flip is what unmounts; the wrapper only closes.
    expect(sheet(renderer)).toBeDefined();
  });

  it('asks the caller before an iOS backdrop tap dismisses and honours a refusal', async () => {
    const onRequestDismiss = vi.fn(() => false);
    const onClose = vi.fn<() => void>();
    const { renderer } = await mount({ onRequestDismiss, onClose });

    await act(async () => {
      nativeSheet.backdropTap();
      await Promise.resolve();
    });

    expect(onRequestDismiss).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ testID: 'sheet-content' })).toHaveLength(1);
  });

  // A gestures-off sheet (a draft's form) never gets the report at all: the
  // wrapper keeps the native report off, and the stub models that gate.
  it('never reports a backdrop tap for a sheet whose gestures are off', async () => {
    const onClose = vi.fn<() => void>();
    const onRequestDismiss = vi.fn(() => false);
    const { renderer } = await mount({ dismissGestures: false, onRequestDismiss, onClose });

    expect(nativeSheet.dismissGestures).toBe(false);

    await act(async () => {
      nativeSheet.backdropTap();
      await Promise.resolve();
    });

    expect(onRequestDismiss).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ testID: 'sheet-content' })).toHaveLength(1);
  });

  // One tap answers once: the wrapper calls the caller's close, the caller
  // drops `visible`, and the dismissal the native sheet then reports must not
  // forward the caller's close a second time.
  it('forwards a reported self-dismissal to the caller exactly once', async () => {
    const onClose = vi.fn<() => void>();
    const { renderer } = await mount({ onClose });

    await act(async () => {
      nativeSheet.backdropTap();
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // The caller flipped `visible` off; the wrapper hands the native sheet its
    // dismissal and the stub reports it back through the close callback.
    await updateSheet(renderer, { visible: false, onClose });
    await act(async () => {
      nativeSheet.dismiss();
      await Promise.resolve();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(sheet(renderer)).toBeUndefined();
  });
});
