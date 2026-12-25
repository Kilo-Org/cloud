/* eslint-disable max-lines -- mounted hook sampling lifecycle suites stay beside the sampling tests they exercise */
import { act, createElement, type RefObject } from 'react';
import { type LayoutChangeEvent, type ViewInstance } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type SheetHeaderTopInset } from '@/lib/form-sheet';
import { renderWithProviders } from '@/test/render-with-providers';

import {
  type PresentedSheetTopClearance,
  usePresentedSheetTopClearance,
} from './use-presented-sheet-top-inset';

type Read = PresentedSheetTopClearance;

const native = vi.hoisted(() => ({
  available: true,
  platform: 'ios' as string,
  insetTop: 20,
  /** The origin every read answers once the queue below is empty. */
  origin: null as number | null,
  /** Origins the next reads answer, in order; each shifts one off. */
  queued: [] as (number | null)[],
  failing: false,
  read: vi.fn<(tag: number) => void>(),
  find: vi.fn<(node: ViewInstance) => number | undefined>(),
}));

vi.mock('react-native', () => ({
  findNodeHandle: native.find,
  Platform: {
    get OS() {
      return native.platform;
    },
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: native.insetTop, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/lib/native-surface-geometry', () => ({
  get isNativeSurfaceGeometryAvailable() {
    return native.available;
  },
  presentedSurfaceOriginTop: (tag: number) => {
    native.read(tag);
    if (native.failing) {
      return Promise.reject(new Error('The native surface view is not mounted.'));
    }
    const queued = native.queued.shift();
    return Promise.resolve(queued === undefined ? native.origin : queued);
  },
}));

const surface: Partial<ViewInstance> = {};
const surfaceRef: RefObject<ViewInstance | null> = { current: surface as ViewInstance };

async function mount(input: {
  topInset?: SheetHeaderTopInset | undefined;
  clearance?: number;
}): Promise<{
  read: () => Read;
  rerender: (overrides?: { clearance?: number }) => Promise<void>;
  unmount: () => void;
}> {
  const current: { topInset: SheetHeaderTopInset | undefined; clearance: number } = {
    topInset: 'topInset' in input ? input.topInset : 'bottom-form-sheet',
    clearance: input.clearance ?? 0,
  };
  let latest: Read | undefined = undefined;
  function Probe() {
    latest = usePresentedSheetTopClearance({
      topInset: current.topInset,
      clearance: current.clearance,
      surfaceRef,
    });
    return null;
  }
  const mounted = await renderWithProviders(createElement(Probe));
  return {
    read: () => {
      if (!latest) {
        throw new Error('hook did not render');
      }
      return latest;
    },
    // The harness reads the mocked safe-area provider at render, so a re-render
    // is how a provider that answered late (0 before it measures) reaches the
    // hook — the same way the real provider's update does.
    rerender: async overrides => {
      if (overrides?.clearance !== undefined) {
        current.clearance = overrides.clearance;
      }
      await act(async () => {
        mounted.renderer.update(createElement(Probe));
        await Promise.resolve();
      });
    },
    unmount: mounted.unmount,
  };
}

/** Runs every sample of a presentation burst and lets its reads settle. */
async function settleBurst(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(1400);
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Runs only the samples owed to the burst's first timer. */
async function settleFirstSample(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(0);
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  native.available = true;
  native.platform = 'ios';
  native.insetTop = 20;
  native.origin = null;
  native.queued = [];
  native.failing = false;
  native.find.mockReturnValue(41);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('usePresentedSheetTopClearance', () => {
  it('covers the status-bar band on a phone whose sheet presents at the window top', async () => {
    // The short phone: iOS's maximum sheet height is the window, so the native
    // origin converts to 0 and the whole 20pt band is above the first row.
    native.origin = 0;
    const mounted = await mount({ clearance: 0 });
    await settleBurst();

    expect(mounted.read().clearance).toBe(20);
    mounted.unmount();
  });

  it('keeps a standard phone unchanged, where the sheet presented below the inset', async () => {
    native.insetTop = 62;
    native.origin = 62;
    const mounted = await mount({ clearance: 0 });
    await settleBurst();

    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });

  it('reads the header view it was handed, once per sample burst', async () => {
    native.origin = 62;
    const mounted = await mount({ clearance: 0 });
    await settleBurst();

    expect(native.find).toHaveBeenCalledWith(surface);
    expect(native.read).toHaveBeenCalled();
    expect(native.read.mock.calls.every(([tag]) => tag === 41)).toBe(true);
    mounted.unmount();
  });

  it('follows the sheet when it moves again after the presentation', async () => {
    native.origin = 62;
    const mounted = await mount({ clearance: 0 });
    await settleBurst();
    expect(mounted.read().clearance).toBe(0);

    // The keyboard expands the sheet to the full detent, which puts its edge at
    // the window top: the header now covers the band.
    native.origin = 0;
    await act(async () => {
      mounted.read().onLayout();
      await Promise.resolve();
    });
    await settleBurst();

    expect(mounted.read().clearance).toBe(20);
    mounted.unmount();
  });

  it('keeps the clearance its surface mode already reserved when that is larger', async () => {
    native.origin = 0;
    const mounted = await mount({ clearance: 51.81 });
    await settleBurst();

    expect(mounted.read().clearance).toBe(51.81);
    mounted.unmount();
  });

  it('adds nothing where the native read answers no origin', async () => {
    native.origin = null;
    const mounted = await mount({ clearance: 0 });
    await settleBurst();

    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });

  it('adds nothing where the binary has no native geometry module', async () => {
    native.available = false;
    const mounted = await mount({ clearance: 0 });
    await settleBurst();

    expect(native.read).not.toHaveBeenCalled();
    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });

  it('adds nothing on Android, whose settled read owns that platform', async () => {
    native.platform = 'android';
    native.origin = 0;
    const mounted = await mount({ clearance: 0 });
    await settleBurst();

    expect(native.read).not.toHaveBeenCalled();
    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });

  it('does not sample at all for a surface mode that cannot reach the window top', async () => {
    // The answer would be discarded, so the native read — one call per sample —
    // must not run for `never`.
    native.origin = 0;
    const mounted = await mount({ topInset: 'never', clearance: 0 });
    await settleBurst();

    expect(native.read).not.toHaveBeenCalled();
    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });

  it('does not sample at all for an iOS page sheet, which pads its own content', async () => {
    native.origin = 0;
    const mounted = await mount({ topInset: 'ios-page-sheet', clearance: 0 });
    await settleBurst();

    expect(native.read).not.toHaveBeenCalled();
    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });

  it('does not sample at all for an always-inset header, whose mode already reserves it', async () => {
    native.origin = 0;
    const mounted = await mount({ topInset: 'always', clearance: 20 });
    await settleBurst();

    expect(native.read).not.toHaveBeenCalled();
    expect(mounted.read().clearance).toBe(20);
    mounted.unmount();
  });

  it('does not sample at all for a header with no surface mode', async () => {
    native.origin = 0;
    const mounted = await mount({ topInset: undefined, clearance: 0 });
    await settleBurst();

    expect(native.read).not.toHaveBeenCalled();
    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });

  it('does not sample at all in a window with no top inset to clear', async () => {
    native.insetTop = 0;
    native.origin = 0;
    const mounted = await mount({ clearance: 0 });
    await settleBurst();

    expect(native.read).not.toHaveBeenCalled();
    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });

  it('starts sampling once the window reports an inset it can clear', async () => {
    // A header can mount before the safe-area provider answers; the gate must
    // then open, not latch closed for the rest of the mount.
    native.insetTop = 0;
    native.origin = 0;
    const mounted = await mount({ clearance: 0 });
    await settleBurst();
    expect(native.read).not.toHaveBeenCalled();

    native.insetTop = 20;
    await mounted.rerender();
    await settleBurst();

    expect(native.read).toHaveBeenCalled();
    expect(mounted.read().clearance).toBe(20);
    mounted.unmount();
  });

  it('keeps its clearance when a read fails instead of taking the header down', async () => {
    native.failing = true;
    const mounted = await mount({ clearance: 4 });
    await settleBurst();

    expect(mounted.read().clearance).toBe(4);
    mounted.unmount();
  });

  it('publishes nothing from a burst the sheet has already replaced', async () => {
    // A sample still in flight when the header lays out again belongs to the
    // presentation before that layout; its answer must not land on the new one.
    // The first burst is queued to answer the window top and the second the
    // settled standard-phone edge.
    native.queued = [0, 62, 62, 62, 62, 62, 62];
    const mounted = await mount({ clearance: 0 });
    await settleFirstSample();

    await act(async () => {
      mounted.read().onLayout();
      await Promise.resolve();
    });
    await settleBurst();

    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });

  it('stops reading after the header unmounts', async () => {
    native.origin = 0;
    const mounted = await mount({ clearance: 0 });
    mounted.unmount();
    native.read.mockClear();
    await settleBurst();

    expect(native.read).not.toHaveBeenCalled();
  });

  it('does nothing where the runtime cannot find a view tag', async () => {
    native.find.mockReturnValue(undefined);
    const mounted = await mount({ clearance: 0 });
    await settleBurst();

    expect(native.read).not.toHaveBeenCalled();
    expect(mounted.read().clearance).toBe(0);
    mounted.unmount();
  });
});

function layoutEvent(layout: {
  x: number;
  y: number;
  width: number;
  height: number;
}): LayoutChangeEvent {
  const event = { nativeEvent: { layout } };
  return event as unknown as LayoutChangeEvent;
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('usePresentedSheetTopClearance sampling lifecycle', () => {
  it('keeps one timer and one burst across intermediate clearance commits', async () => {
    native.insetTop = 20;
    native.queued = [40, 30, 20, 10, 0, 0];
    const mounted = await mount({ clearance: 0 });

    // Let the mount burst get underway before the first layout reports its
    // baseline geometry, so a restart here would shift the remaining samples.
    await advance(100);
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 100 }));
      await Promise.resolve();
    });
    expect(native.read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    // The next sample is still owed at the burst's original 120ms offset; a
    // restarted burst would instead fire a fresh 0ms sample.
    await advance(19);
    expect(native.read).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(native.read).toHaveBeenCalledTimes(2);

    // Four samples run up to 500ms; the sample at 500ms sets clearance to 10,
    // which grows the header from 100 to 110.
    await advance(380);
    expect(mounted.read().clearance).toBe(10);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 110 }));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);

    // The sample at 750ms sets clearance to 20, growing the header to 120.
    await advance(250);
    expect(mounted.read().clearance).toBe(20);
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 120 }));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);

    await advance(700);
    expect(native.read).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(0);
    mounted.unmount();
  });

  it('consumes one pending clearance delta per layout when commits arrive together', async () => {
    native.insetTop = 20;
    native.queued = [40, 30, 20, 10, 0, 0];
    const mounted = await mount({ clearance: 0 });
    await advance(100);
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 100 }));
      await Promise.resolve();
    });

    // Let both clearance commits land before any layout reports either: the
    // first event accounts for the 500ms commit, the second for the 750ms one.
    // Advance to each commit separately so React flushes its layout effect for
    // each, rather than coalescing both into one delta.
    await advance(400);
    expect(mounted.read().clearance).toBe(10);
    await advance(250);
    expect(mounted.read().clearance).toBe(20);
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 110 }));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 120 }));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);

    await advance(250);
    expect(native.read).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(0);
    mounted.unmount();
  });

  it('drops pending clearance tracking when the surface stops being readable', async () => {
    native.origin = 62;
    const mounted = await mount({ clearance: 0 });
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 100 }));
      await Promise.resolve();
    });
    await settleBurst();
    expect(vi.getTimerCount()).toBe(0);

    // The window reports no inset, so the surface cannot sample, and a
    // clearance change while unreadable must not be queued as a pending commit.
    native.insetTop = 0;
    await mounted.rerender();
    await mounted.rerender({ clearance: 30 });
    native.insetTop = 20;
    await mounted.rerender();
    await settleBurst();
    expect(vi.getTimerCount()).toBe(0);

    // An external height change equal to the unreadable delta must still start
    // a fresh burst now that the surface is readable again.
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 130 }));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);
    mounted.unmount();
  });

  it('cancels an in-flight burst and starts one fresh burst on external layout', async () => {
    native.origin = 62;
    const mounted = await mount({ clearance: 0 });
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 100 }));
      await Promise.resolve();
    });
    await advance(0);
    expect(native.read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 150 }));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);

    await advance(1400);
    expect(native.read).toHaveBeenCalledTimes(7);
    expect(vi.getTimerCount()).toBe(0);
    mounted.unmount();
  });

  it('restarts sampling when the reported height changes unexpectedly', async () => {
    native.origin = 62;
    const mounted = await mount({ clearance: 0 });
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 100 }));
      await Promise.resolve();
    });
    await advance(0);
    expect(native.read).toHaveBeenCalledTimes(1);

    // No clearance commit is pending, so this height change is external.
    await act(async () => {
      mounted.read().onLayout(layoutEvent({ x: 0, y: 0, width: 320, height: 112 }));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);

    await advance(1400);
    expect(native.read).toHaveBeenCalledTimes(7);
    mounted.unmount();
  });

  it('clears the pending sample timer on unmount', async () => {
    native.origin = 0;
    const mounted = await mount({ clearance: 0 });
    expect(vi.getTimerCount()).toBe(1);

    mounted.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await advance(1400);
    expect(native.read).not.toHaveBeenCalled();
  });
});
