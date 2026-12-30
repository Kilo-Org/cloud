import { createElement, useRef } from 'react';
import { type ViewInstance } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type SettledSheetHeaderTopClearance,
  sheetHeaderSettledTopClearance,
  sheetHeaderTopClearance,
  type SheetHeaderTopInset,
  useFormSheetDetents,
  useFormSheetScreenOptions,
  useSettledSheetHeaderTopClearance,
  useSheetHeaderTopClearance,
} from '@/lib/form-sheet';
import { act, TestRenderer } from '@/test/renderer';

const mocks = vi.hoisted(() => {
  const platform = { OS: 'android' as string };
  const insets = { top: 0, bottom: 0, left: 0, right: 0 };
  const statusBar = { currentHeight: null as number | null };
  const dimensions = { height: 800 };
  // The native startup metrics: a frame height of 0 matches no window, which is
  // the state a runtime without them reports.
  const initial = { insets: { top: 0 }, frame: { height: 0 } };
  const keyboardListeners: { event: string; listener: () => void }[] = [];
  const keyboard = {
    addListener: vi.fn((event: string, listener: () => void) => {
      const entry = { event, listener };
      keyboardListeners.push(entry);
      return {
        remove: () => {
          const index = keyboardListeners.indexOf(entry);
          if (index !== -1) {
            keyboardListeners.splice(index, 1);
          }
        },
      };
    }),
  };
  const emitKeyboard = (event: string) => {
    for (const entry of keyboardListeners) {
      if (entry.event === event) {
        entry.listener();
      }
    }
  };
  return {
    platform,
    insets,
    statusBar,
    dimensions,
    initial,
    keyboard,
    emitKeyboard,
    useSafeAreaInsets: vi.fn(() => insets),
    useWindowDimensions: vi.fn(() => dimensions),
  };
});

vi.mock('react-native', () => ({
  Keyboard: mocks.keyboard,
  Platform: mocks.platform,
  StatusBar: mocks.statusBar,
  useWindowDimensions: mocks.useWindowDimensions,
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: mocks.useSafeAreaInsets,
  initialWindowMetrics: mocks.initial,
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#101010' }),
}));

describe('useFormSheetDetents', () => {
  beforeEach(() => {
    mocks.platform.OS = 'android';
    mocks.insets.top = 0;
    mocks.statusBar.currentHeight = null;
    mocks.dimensions.height = 800;
    mocks.initial.insets.top = 0;
    mocks.initial.frame.height = 0;
    vi.clearAllMocks();
  });

  it('keeps the Android detent that subtracts the safe-area top', () => {
    mocks.insets.top = 47;

    expect(useFormSheetDetents()).toEqual({
      fullSheetDetent: (800 - 47) / 800,
    });
  });

  it('keeps the Android detent that subtracts the StatusBar fallback', () => {
    mocks.insets.top = 0;
    mocks.statusBar.currentHeight = 24;

    expect(useFormSheetDetents()).toEqual({
      fullSheetDetent: (800 - 24) / 800,
    });
  });

  it('takes the inset the startup metrics carry while the provider answers 0', () => {
    mocks.dimensions.height = 914;
    mocks.statusBar.currentHeight = 24;
    mocks.initial.insets.top = 51.8;
    mocks.initial.frame.height = 914;

    expect(useFormSheetDetents()).toEqual({ fullSheetDetent: (914 - 51.8) / 914 });
  });

  it('ignores startup metrics that describe another window', () => {
    mocks.dimensions.height = 914;
    mocks.statusBar.currentHeight = 24;
    mocks.initial.insets.top = 51.8;
    mocks.initial.frame.height = 480;

    expect(useFormSheetDetents()).toEqual({ fullSheetDetent: (914 - 24) / 914 });
  });

  it('keeps the iOS detent at 1', () => {
    mocks.platform.OS = 'ios';
    mocks.insets.top = 47;

    expect(useFormSheetDetents()).toEqual({ fullSheetDetent: 1 });
  });
});

describe('useFormSheetScreenOptions', () => {
  beforeEach(() => {
    mocks.platform.OS = 'android';
    mocks.insets.top = 0;
    mocks.statusBar.currentHeight = null;
    mocks.dimensions.height = 800;
    mocks.initial.insets.top = 0;
    mocks.initial.frame.height = 0;
    vi.clearAllMocks();
  });

  it('overflows the top inset on Android so the detent fills the window bottom', () => {
    mocks.insets.top = 47;

    expect(useFormSheetScreenOptions()).toEqual({
      presentation: 'formSheet',
      sheetAllowedDetents: [0.5, (800 - 47) / 800],
      sheetGrabberVisible: true,
      headerShown: false,
      sheetShouldOverflowTopInset: true,
      contentStyle: { backgroundColor: '#101010' },
    });
  });

  it('keeps the overflow flag on iOS, where the native sheet ignores it', () => {
    mocks.platform.OS = 'ios';
    mocks.insets.top = 47;

    expect(useFormSheetScreenOptions()).toEqual({
      presentation: 'formSheet',
      sheetAllowedDetents: [0.5, 1],
      sheetGrabberVisible: true,
      headerShown: false,
      sheetShouldOverflowTopInset: true,
      contentStyle: { backgroundColor: '#101010' },
    });
  });

  it('presents a searchable picker at the full detent on Android', () => {
    mocks.insets.top = 47;

    expect(useFormSheetScreenOptions({ searchable: true }).sheetAllowedDetents).toEqual([
      (800 - 47) / 800,
    ]);
  });

  it('keeps both detents for a searchable picker on a tall iOS window', () => {
    mocks.platform.OS = 'ios';
    mocks.dimensions.height = 800;

    expect(useFormSheetScreenOptions({ searchable: true }).sheetAllowedDetents).toEqual([0.5, 1]);
  });

  it('presents a searchable picker at the full detent on a short iOS window', () => {
    mocks.platform.OS = 'ios';
    mocks.dimensions.height = 500;

    expect(useFormSheetScreenOptions({ searchable: true }).sheetAllowedDetents).toEqual([1]);
  });

  it('keeps both detents when the searchable option is false', () => {
    expect(useFormSheetScreenOptions({ searchable: false }).sheetAllowedDetents).toEqual([
      0.5,
      (800 - 0) / 800,
    ]);
  });

  it('reads window dimensions once per call', () => {
    useFormSheetScreenOptions({ searchable: true });

    expect(mocks.useWindowDimensions).toHaveBeenCalledTimes(1);
  });
});

describe('sheetHeaderTopClearance', () => {
  const clearance = (
    topInset: SheetHeaderTopInset,
    platform: string,
    insets: { screen?: number; window?: number; statusBar?: number } = {}
  ) =>
    sheetHeaderTopClearance({
      topInset,
      platform,
      screenTopInset: insets.screen ?? 0,
      windowTopInset: insets.window ?? 0,
      statusBarHeight: insets.statusBar ?? 0,
    });

  it('clears the status bar on every platform for a surface that owns the window top', () => {
    expect(clearance('always', 'android', { screen: 51.81, window: 51.81, statusBar: 51.81 })).toBe(
      51.81
    );
    expect(clearance('always', 'ios', { screen: 59, window: 59 })).toBe(59);
  });

  it('falls back to the status-bar height while the window inset is unresolved', () => {
    expect(clearance('always', 'android', { statusBar: 51.81 })).toBe(51.81);
    // The Android surface reaches the window top, so the resolution of the
    // window inset must not change the reserve the first frame already had —
    // that change is the 51.8 dp header shift.
    expect(clearance('android-window-top', 'android', { statusBar: 51.81 })).toBe(51.81);
    expect(
      clearance('android-window-top', 'android', { screen: 51.81, window: 51.81, statusBar: 51.81 })
    ).toBe(51.81);
  });

  it('reserves nothing over the iOS sheet that presents below the status bar', () => {
    const ios = { screen: 59, window: 59 };

    expect(clearance('android-window-top', 'ios', ios)).toBe(0);
    expect(clearance('bottom-form-sheet', 'ios', ios)).toBe(0);
    expect(clearance('ios-page-sheet', 'ios', ios)).toBe(0);
    expect(clearance('never', 'ios', ios)).toBe(0);
  });

  it('leaves the detent-capped Android sheet edge to clear the status bar', () => {
    expect(
      clearance('bottom-form-sheet', 'android', {
        screen: 51.81,
        window: 51.81,
        statusBar: 51.81,
      })
    ).toBe(0);
    expect(clearance('bottom-form-sheet', 'android')).toBe(0);
    expect(clearance('bottom-form-sheet', 'android', { screen: 24 })).toBe(24);
  });

  it('reserves nothing for a sheet that never reaches the window top', () => {
    const android = { screen: 51.81, window: 51.81, statusBar: 51.81 };

    expect(clearance('never', 'android', android)).toBe(0);
    expect(clearance('ios-page-sheet', 'android', android)).toBe(0);
  });
});

describe('sheetHeaderSettledTopClearance', () => {
  it('covers the inset the surface edge leaves above the header', () => {
    // The list settings sheet: the platform settled its header 24 dp from the
    // window top inside a 51.81 dp inset (the status bar carries a display
    // cutout here).
    expect(
      sheetHeaderSettledTopClearance({ clearance: 0, insetTop: 51.81, headerTop: 24 })
    ).toBeCloseTo(27.81);
  });

  it('keeps the clearance the surface mode already reserved', () => {
    expect(
      sheetHeaderSettledTopClearance({ clearance: 51.81, insetTop: 51.81, headerTop: 0 })
    ).toBe(51.81);
  });

  it('adds nothing when the sheet settled below the whole inset', () => {
    expect(
      sheetHeaderSettledTopClearance({ clearance: 0, insetTop: 51.81, headerTop: 457.14 })
    ).toBe(0);
  });

  it('never reserves more than the inset the header overlaps', () => {
    expect(sheetHeaderSettledTopClearance({ clearance: 0, insetTop: 51.81, headerTop: -12 })).toBe(
      51.81
    );
  });
});

describe('useSheetHeaderTopClearance', () => {
  beforeEach(() => {
    mocks.platform.OS = 'android';
    mocks.insets.top = 0;
    mocks.statusBar.currentHeight = null;
    vi.clearAllMocks();
  });

  it('keeps the first frame settled while the window inset is still unresolved', () => {
    mocks.statusBar.currentHeight = 51.81;

    expect(useSheetHeaderTopClearance('android-window-top')).toBe(51.81);

    mocks.insets.top = 51.81;

    expect(useSheetHeaderTopClearance('android-window-top')).toBe(51.81);
  });
});

describe('useSettledSheetHeaderTopClearance', () => {
  type Surface = { getBoundingClientRect: () => { top: number } };
  type ProbeProps = {
    topInset?: SheetHeaderTopInset;
    clearance?: number;
    surface: Surface;
  };

  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  let result: SettledSheetHeaderTopClearance | undefined = undefined;

  function Probe({ topInset = 'android-window-top', clearance = 0, surface }: ProbeProps) {
    const surfaceRef = useRef<ViewInstance | null>(null);
    surfaceRef.current = surface as unknown as ViewInstance;
    result = useSettledSheetHeaderTopClearance({ topInset, clearance, surfaceRef });
    return null;
  }

  async function mountProbe(props: ProbeProps) {
    await act(() => {
      renderer = TestRenderer.create(createElement(Probe, props));
    });
  }

  async function updateProbe(props: ProbeProps) {
    await act(() => {
      renderer?.update(createElement(Probe, props));
    });
  }

  async function advanceBy(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  beforeEach(() => {
    mocks.platform.OS = 'android';
    mocks.insets.top = 51.81;
    mocks.statusBar.currentHeight = null;
    vi.clearAllMocks();
    vi.useFakeTimers();
    result = undefined;
  });

  afterEach(() => {
    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('keeps one pending sample and coalesces overlapping movement bursts', async () => {
    let calls = 0;
    const surface: Surface = {
      getBoundingClientRect: () => {
        calls += 1;
        return { top: 32 };
      },
    };

    await mountProbe({ surface, clearance: 12 });
    expect(vi.getTimerCount()).toBe(1);
    expect(calls).toBe(0);

    // Presentation offsets: 0, 120, 280, 500, 750 ms.
    await advanceBy(0);
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    await advanceBy(119);
    expect(calls).toBe(1);
    await advanceBy(1);
    expect(calls).toBe(2);
    await advanceBy(160);
    expect(calls).toBe(3);
    await advanceBy(220);
    expect(calls).toBe(4);
    await advanceBy(250);
    expect(calls).toBe(5);
    expect(vi.getTimerCount()).toBe(0);
    expect(result?.clearance).toBeCloseTo(19.81);

    // Overlapping layout and keyboard triggers replace the pending burst.
    act(() => {
      result?.onLayout();
      result?.onLayout();
      mocks.emitKeyboard('keyboardDidShow');
      mocks.emitKeyboard('keyboardDidShow');
      result?.onLayout();
    });
    expect(vi.getTimerCount()).toBe(1);

    // Movement offsets: 0, 100, 200, 320, 450, 600, 800, 1000 ms.
    await advanceBy(0);
    expect(calls).toBe(6);
    await advanceBy(100);
    expect(calls).toBe(7);
    await advanceBy(100);
    expect(calls).toBe(8);
    await advanceBy(120);
    expect(calls).toBe(9);
    await advanceBy(130);
    expect(calls).toBe(10);
    await advanceBy(150);
    expect(calls).toBe(11);
    await advanceBy(200);
    expect(calls).toBe(12);
    await advanceBy(200);
    expect(calls).toBe(13);
    expect(vi.getTimerCount()).toBe(0);
    await advanceBy(2000);
    expect(calls).toBe(13);
  });

  it('clears the pending sample on unmount', async () => {
    let calls = 0;
    const surface: Surface = {
      getBoundingClientRect: () => {
        calls += 1;
        return { top: 32 };
      },
    };

    await mountProbe({ surface });
    await advanceBy(120);
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
    expect(vi.getTimerCount()).toBe(0);

    await advanceBy(2000);
    expect(calls).toBe(2);
  });

  it('clears the pending sample when the read becomes unreadable', async () => {
    let calls = 0;
    const surface: Surface = {
      getBoundingClientRect: () => {
        calls += 1;
        return { top: 32 };
      },
    };

    await mountProbe({ surface });
    await advanceBy(120);
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(1);

    await updateProbe({ surface, topInset: 'never' });
    expect(vi.getTimerCount()).toBe(0);

    await advanceBy(2000);
    expect(calls).toBe(2);

    act(() => {
      mocks.emitKeyboard('keyboardDidShow');
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the smallest finite top across failed and noisy samples', async () => {
    const reads = [
      () => {
        throw new Error('mid-teardown');
      },
      () => ({ top: Number.NaN }),
      () => ({ top: 40 }),
      () => ({ top: 24 }),
      () => ({ top: 60 }),
    ];
    let calls = 0;
    const surface: Surface = {
      getBoundingClientRect: () => {
        const read = reads[Math.min(calls, reads.length - 1)];
        calls += 1;
        return read === undefined ? { top: Number.NaN } : read();
      },
    };

    await mountProbe({ surface, clearance: 0 });
    await advanceBy(750);
    expect(calls).toBe(5);
    expect(result?.clearance).toBeCloseTo(27.81);
  });
});
