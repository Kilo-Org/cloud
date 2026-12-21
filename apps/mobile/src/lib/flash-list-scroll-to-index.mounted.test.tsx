/* eslint-disable max-lines -- test-renderer is the DOM-free renderer used to mount React/RN trees under vitest (same pattern as the component mounted suites) */
/**
 * Dependency-contract test for the `scrollToIndex` bound in the FlashList
 * patch carried in `patches/@shopify+flash-list@2.3.3.patch`
 * (KILO-APP-6VT: "Maximum update depth exceeded" in `scrollToIndex`).
 *
 * The unpatched hook re-measures the target after every step. When measured
 * item heights keep moving the target past both the initial target and the
 * initial start offset, it restarts from step 0 with no bound, and the
 * callback chain runs synchronously inside a layout effect, so each restart
 * stacks another `setRenderId` on the same commit until React's nested-update
 * limit throws. Overlapping calls stack their own chains on top.
 *
 * The patch gives each call a generation token (a newer call supersedes an
 * in-flight one, which resolves cleanly and stops stepping) and bounds the
 * total steps at `steps * 3`. This suite runs the real patched hook against a
 * fake manager, so it fails again if the patch is dropped: the shifting
 * layout case recurses without bound, and the overlapping case steps twice.
 */
import { type FlashListRef } from '@shopify/flash-list/dist/FlashListRef';
import { type CompatScroller } from '@shopify/flash-list/dist/recyclerview/components/CompatScroller';
import { type ScrollAnchorRef } from '@shopify/flash-list/dist/recyclerview/components/ScrollAnchor';
import { type RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager';
import { useRecyclerViewController } from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';
import { createElement, type RefObject, useRef } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

// The hook's module graph reads only `I18nManager.isRTL` from react-native.
vi.mock('react-native', () => ({ I18nManager: { isRTL: false } }));

type Layout = { x: number; y: number; width: number; height: number };
type Row = { key: string };
type Controller = {
  applyOffsetCorrection: () => void;
  handlerMethods: FlashListRef<Row>;
};
type ScrollToParams = { x: number; y: number; animated?: boolean };
type ScrollToMock = Mock<(params: ScrollToParams) => void>;
type ScrollToEndMock = Mock<(params: { animated?: boolean }) => void>;
type UpdateScrollOffsetMock = Mock<(offset: number) => number | undefined>;
type SetOffsetProjectionEnabledMock = Mock<(enabled: boolean) => void>;

type FakeManager = {
  manager: RecyclerViewManager<Row>;
  scrollTo: ScrollToMock;
  scrollToEnd: ScrollToEndMock;
  updateScrollOffset: UpdateScrollOffsetMock;
  setOffsetProjectionEnabled: SetOffsetProjectionEnabledMock;
};

type Harness = { controller: Controller | undefined };

/**
 * A manager over ten rows whose layout for row 2 is `layout()`. `queued`
 * leaves the update callback pending (the hook queues it and a later
 * `applyOffsetCorrection` flush runs it, as the list's layout effect does);
 * otherwise the callback runs synchronously, as it does when the manager
 * reports no offset change. The manager type requires the whole list
 * surface; this suite drives only the reads `scrollToIndex` makes, so the
 * partial fake is cast once, here, with that limit stated.
 */
function fakeManager(options: {
  layout: () => Layout | undefined;
  queued: boolean;
  dataLength?: () => number;
  engagedIncludes?: () => boolean;
}): FakeManager {
  const scrollTo = vi.fn<(params: ScrollToParams) => void>();
  const scrollToEnd = vi.fn<(params: { animated?: boolean }) => void>();
  const updateScrollOffset = vi.fn<(offset: number) => number | undefined>(() =>
    options.queued ? 1 : undefined
  );
  const setOffsetProjectionEnabled = vi.fn<(enabled: boolean) => void>();
  const data = Array.from({ length: 10 }, (_, index) => ({ key: `row-${index}` }));
  const tryGetLayout = () => options.layout();
  const fake = {
    props: {
      horizontal: false,
      // A shrinking fake shrinks its rows too, so `scrollToEnd` targets the
      // new last index, as it does when the real list loses rows.
      get data() {
        return data.slice(0, options.dataLength?.() ?? data.length);
      },
    },
    firstItemOffset: 0,
    getDataLength: () => options.dataLength?.() ?? data.length,
    // By default the last row reads as engaged, so `scrollToEnd` settles on
    // its own 0ms timer instead of starting a nested scrollToIndex.
    getEngagedIndices: () => ({
      includes: () => options.engagedIncludes?.() ?? true,
    }),
    setOffsetProjectionEnabled,
    setScrollDirection: vi.fn(),
    getLayout: (index: number) => {
      const layout = options.layout();
      // The real manager throws past the layout table; the patched hook
      // reads through `tryGetLayout` and must never reach this throw.
      if (layout === undefined) {
        throw new Error('index out of bounds, not enough layouts');
      }
      void index;
      return layout;
    },
    tryGetLayout,
    getAbsoluteLastScrollOffset: () => 0,
    getWindowSize: () => ({ width: 320, height: 600 }),
    getMaxScrollOffset: () => 100_000,
    updateScrollOffset,
    getIsFirstLayoutComplete: () => false,
    getInitialScrollIndex: () => -1,
  };
  return {
    manager: fake as unknown as RecyclerViewManager<Row>,
    scrollTo,
    scrollToEnd,
    updateScrollOffset,
    setOffsetProjectionEnabled,
  };
}

function HarnessView(props: {
  manager: RecyclerViewManager<Row>;
  harness: Harness;
  scrollTo: ScrollToMock;
  scrollToEnd: ScrollToEndMock;
}) {
  const ref = useRef<FlashListRef<Row>>(null);
  // The fake scroll view, typed through the library's own boundary once here.
  const scrollViewRef = useRef({
    scrollTo: props.scrollTo,
    scrollToEnd: props.scrollToEnd,
  }) as unknown as RefObject<CompatScroller>;
  // The library types this ref as non-null, so seed it with a fake anchor
  // instead of null; offset correction never pauses in these cases.
  const scrollAnchorRef = useRef<ScrollAnchorRef>({
    scrollBy: vi.fn<(offset: number) => void>(),
  });
  props.harness.controller = useRecyclerViewController(
    props.manager,
    ref,
    scrollViewRef,
    scrollAnchorRef
  );
  return null;
}

function mount(fake: FakeManager): {
  harness: Harness;
  renderer: TestRenderer.ReactTestRenderer;
} {
  const harness: Harness = { controller: undefined };
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(HarnessView, {
        manager: fake.manager,
        harness,
        scrollTo: fake.scrollTo,
        scrollToEnd: fake.scrollToEnd,
      })
    );
  });
  const renderer = ref.current;
  if (!renderer || !harness.controller) {
    throw new Error('renderer was not created');
  }
  return { harness, renderer };
}

function handlerMethods(harness: Harness): Controller['handlerMethods'] {
  if (!harness.controller) {
    throw new Error('controller was not captured');
  }
  return harness.controller.handlerMethods;
}

/** Await `promise` and record settlement on `state` for later assertions. */
async function trackSettled(promise: Promise<void>, state: { done: boolean }): Promise<void> {
  await promise;
  state.done = true;
}

/** Run the queued scroll callbacks `times` times, as layout effects do. */
function flushQueued(harness: Harness, times: number): void {
  for (let flush = 0; flush < times; flush += 1) {
    act(() => {
      harness.controller?.applyOffsetCorrection();
    });
  }
}

const mounted: TestRenderer.ReactTestRenderer[] = [];

afterEach(() => {
  while (mounted.length > 0) {
    const renderer = mounted.pop();
    if (renderer) {
      act(() => {
        renderer.unmount();
      });
    }
  }
});

function mountFake(fake: FakeManager): Harness {
  const { harness, renderer } = mount(fake);
  mounted.push(renderer);
  return harness;
}

describe('FlashList scrollToIndex bound (KILO-APP-6VT)', () => {
  it('terminates when measured heights keep moving the target past the start offset', async () => {
    // Every read reports the row 100px lower than the read before, so the
    // restart condition stays true forever in the unpatched hook.
    let reads = 0;
    const fake = fakeManager({
      layout: () => {
        reads += 1;
        return { x: 0, y: 1000 + reads * 100, width: 320, height: 50 };
      },
      queued: false,
    });
    const harness = mountFake(fake);

    const state = { done: false };
    await act(async () => {
      await trackSettled(
        handlerMethods(harness).scrollToIndex({ index: 2, animated: false }),
        state
      );
    });

    expect(state.done).toBe(true);
    // 5 steps per attempt, bounded at three attempts: 15 updates, well
    // under React's 50 nested-update limit that the bug hit.
    expect(fake.updateScrollOffset.mock.calls.length).toBeLessThanOrEqual(15);
    expect(fake.scrollTo.mock.calls.length).toBeGreaterThan(0);
  });

  it('supersedes an in-flight call when a second scrollToIndex starts', async () => {
    const fake = fakeManager({
      layout: () => ({ x: 0, y: 1000, width: 320, height: 50 }),
      queued: true,
    });
    const harness = mountFake(fake);

    const firstState = { done: false };
    const secondState = { done: false };
    const captured: { first?: Promise<void>; second?: Promise<void> } = {};
    act(() => {
      captured.first = handlerMethods(harness).scrollToIndex({
        index: 2,
        animated: false,
      });
      captured.second = handlerMethods(harness).scrollToIndex({
        index: 2,
        animated: false,
      });
    });
    if (!captured.first || !captured.second) {
      throw new Error('scrollToIndex promises were not captured');
    }
    const firstTracked = trackSettled(captured.first, firstState);
    const secondTracked = trackSettled(captured.second, secondState);
    // One queued step per call so far; neither has been flushed yet.
    expect(fake.updateScrollOffset.mock.calls.length).toBe(2);

    // Each flush runs the queued callbacks, as the list's layout effect
    // does after a render. The superseded call resolves on the first
    // flush and never steps again; the live call needs one flush per
    // remaining step (5 total). `finishScrollToIndex` then resolves on a
    // 200ms timer, which the tracked awaits below wait out.
    for (let flush = 0; flush < 8; flush += 1) {
      act(() => {
        harness.controller?.applyOffsetCorrection();
      });
    }
    await act(async () => {
      await firstTracked;
    });
    expect(firstState.done).toBe(true);

    await act(async () => {
      await secondTracked;
    });
    expect(secondState.done).toBe(true);
    // The first call's opening step plus the second call's 5 steps. The
    // unpatched hook steps the first call to completion too.
    expect(fake.updateScrollOffset.mock.calls.length).toBe(6);
    expect(fake.scrollTo.mock.calls.length).toBe(1);
  });

  it('still completes a normal scroll and lands on the target offset', async () => {
    const fake = fakeManager({
      layout: () => ({ x: 0, y: 1000, width: 320, height: 50 }),
      queued: false,
    });
    const harness = mountFake(fake);

    await act(async () => {
      await handlerMethods(harness).scrollToIndex({ index: 2, animated: false });
    });

    expect(fake.updateScrollOffset.mock.calls.length).toBe(5);
    expect(fake.scrollTo).toHaveBeenLastCalledWith({
      x: 0,
      y: 1000,
      animated: false,
    });
  });

  it('re-enables offset correction when the layout disappears mid-scroll', async () => {
    // The row is measured for the opening reads, then the list shrinks and
    // its layout is gone by the time the first queued step re-measures.
    let layoutVisible = true;
    const fake = fakeManager({
      layout: () => (layoutVisible ? { x: 0, y: 1000, width: 320, height: 50 } : undefined),
      queued: true,
    });
    const harness = mountFake(fake);

    const state = { done: false };
    const captured: { promise?: Promise<void> } = {};
    act(() => {
      captured.promise = handlerMethods(harness).scrollToIndex({
        index: 2,
        animated: false,
      });
    });
    if (!captured.promise) {
      throw new Error('scrollToIndex promise was not captured');
    }
    const tracked = trackSettled(captured.promise, state);
    // scrollToIndex paused offset correction and queued its first step.
    expect(fake.setOffsetProjectionEnabled).toHaveBeenLastCalledWith(false);
    expect(fake.updateScrollOffset.mock.calls.length).toBe(1);

    layoutVisible = false;
    act(() => {
      harness.controller?.applyOffsetCorrection();
    });
    await act(async () => {
      await tracked;
    });

    // The shrink must not leave correction paused for the rest of the
    // list's life: the exit re-enables it before resolving.
    expect(state.done).toBe(true);
    expect(fake.setOffsetProjectionEnabled).toHaveBeenLastCalledWith(true);
    expect(fake.updateScrollOffset.mock.calls.length).toBe(1);
    expect(fake.scrollTo.mock.calls.length).toBe(0);
  });

  it('resolves cleanly when the layout table no longer holds the index', async () => {
    const fake = fakeManager({ layout: () => undefined, queued: false });
    const harness = mountFake(fake);

    await act(async () => {
      await handlerMethods(harness).scrollToIndex({ index: 2, animated: false });
    });

    expect(fake.updateScrollOffset.mock.calls.length).toBe(0);
    expect(fake.scrollTo.mock.calls.length).toBe(0);
    expect(fake.setOffsetProjectionEnabled).toHaveBeenLastCalledWith(true);
  });

  it('does not let an out-of-range call supersede an in-flight scroll', async () => {
    const fake = fakeManager({
      layout: () => ({ x: 0, y: 1000, width: 320, height: 50 }),
      queued: true,
    });
    const harness = mountFake(fake);

    const firstState = { done: false };
    const secondState = { done: false };
    const captured: { first?: Promise<void>; second?: Promise<void> } = {};
    act(() => {
      captured.first = handlerMethods(harness).scrollToIndex({ index: 2, animated: false });
    });
    if (!captured.first) {
      throw new Error('first scrollToIndex promise was not captured');
    }
    const firstTracked = trackSettled(captured.first, firstState);
    expect(fake.updateScrollOffset.mock.calls.length).toBe(1);

    // Index 99 is past the data, so this call resolves without starting;
    // it must not cancel the in-flight call above.
    await act(async () => {
      await trackSettled(
        handlerMethods(harness).scrollToIndex({ index: 99, animated: false }),
        secondState
      );
    });
    expect(secondState.done).toBe(true);
    expect(fake.updateScrollOffset.mock.calls.length).toBe(1);

    flushQueued(harness, 8);
    await act(async () => {
      await firstTracked;
    });

    expect(firstState.done).toBe(true);
    expect(fake.updateScrollOffset.mock.calls.length).toBe(5);
    expect(fake.scrollTo.mock.calls.length).toBe(1);
    expect(fake.setOffsetProjectionEnabled).toHaveBeenLastCalledWith(true);
  });

  it('re-enables offset correction when the data shrinks below the index mid-scroll', async () => {
    let dataLength = 10;
    const fake = fakeManager({
      layout: () => ({ x: 0, y: 1000, width: 320, height: 50 }),
      queued: true,
      dataLength: () => dataLength,
    });
    const harness = mountFake(fake);

    const state = { done: false };
    const captured: { promise?: Promise<void> } = {};
    act(() => {
      captured.promise = handlerMethods(harness).scrollToIndex({
        index: 2,
        animated: false,
      });
    });
    if (!captured.promise) {
      throw new Error('scrollToIndex promise was not captured');
    }
    const tracked = trackSettled(captured.promise, state);
    expect(fake.setOffsetProjectionEnabled).toHaveBeenLastCalledWith(false);
    expect(fake.updateScrollOffset.mock.calls.length).toBe(1);

    // The list shrinks past the target before the first queued step runs.
    dataLength = 2;
    flushQueued(harness, 1);
    await act(async () => {
      await tracked;
    });

    expect(state.done).toBe(true);
    expect(fake.setOffsetProjectionEnabled).toHaveBeenLastCalledWith(true);
    expect(fake.updateScrollOffset.mock.calls.length).toBe(1);
    expect(fake.scrollTo.mock.calls.length).toBe(0);
  });

  it('keeps the nested scroll pause when the data shrinks below the index', async () => {
    let dataLength = 10;
    const fake = fakeManager({
      layout: () => ({ x: 0, y: 1000, width: 320, height: 50 }),
      queued: true,
      dataLength: () => dataLength,
      // The last row is not engaged, so scrollToEnd starts a nested
      // scrollToIndex to the new last row instead of settling alone.
      engagedIncludes: () => false,
    });
    const harness = mountFake(fake);

    const state = { done: false };
    const captured: { promise?: Promise<void> } = {};
    act(() => {
      captured.promise = handlerMethods(harness).scrollToIndex({
        index: 8,
        animated: false,
      });
    });
    if (!captured.promise) {
      throw new Error('scrollToIndex promise was not captured');
    }
    const tracked = trackSettled(captured.promise, state);
    expect(fake.updateScrollOffset.mock.calls.length).toBe(1);

    // Shrink below index 8, then run the queued step: the branch restores
    // correction, then scrollToEnd synchronously starts the nested scroll
    // to row 4, which pauses correction again.
    dataLength = 5;
    flushQueued(harness, 1);
    await act(async () => {
      await tracked;
    });

    expect(state.done).toBe(true);
    // Outer start, restore before scrollToEnd, nested start. Restoring
    // after scrollToEnd would leave the last call `true` here, undoing
    // the nested scroll's pause while it is still in flight.
    expect(fake.setOffsetProjectionEnabled.mock.calls).toEqual([[false], [true], [false]]);
    expect(fake.updateScrollOffset.mock.calls.length).toBe(2);

    // The nested scroll then runs to its own finish and re-enables.
    flushQueued(harness, 8);
    await vi.waitFor(() => {
      expect(fake.setOffsetProjectionEnabled).toHaveBeenLastCalledWith(true);
    });

    expect(fake.updateScrollOffset.mock.calls.length).toBe(6);
    expect(fake.scrollTo.mock.calls.length).toBe(1);
  });

  it('does not re-enable offset correction from a superseded finish timer', async () => {
    const fake = fakeManager({
      layout: () => ({ x: 0, y: 1000, width: 320, height: 50 }),
      queued: true,
    });
    const harness = mountFake(fake);

    const firstState = { done: false };
    const secondState = { done: false };
    const captured: { first?: Promise<void>; second?: Promise<void> } = {};
    act(() => {
      captured.first = handlerMethods(harness).scrollToIndex({
        index: 2,
        animated: false,
      });
    });
    if (!captured.first) {
      throw new Error('first scrollToIndex promise was not captured');
    }
    const firstTracked = trackSettled(captured.first, firstState);

    // Drive the first call to its finish: the scroll lands and only the
    // 200ms re-enable timer is outstanding.
    flushQueued(harness, 5);
    expect(fake.scrollTo.mock.calls.length).toBe(1);

    // A second call starts (and pauses correction again) before that
    // timer fires. The second call stays queued, so no new finish timer
    // of its own is running yet.
    act(() => {
      captured.second = handlerMethods(harness).scrollToIndex({
        index: 3,
        animated: false,
      });
    });
    if (!captured.second) {
      throw new Error('second scrollToIndex promise was not captured');
    }
    const secondTracked = trackSettled(captured.second, secondState);
    expect(fake.setOffsetProjectionEnabled.mock.calls).toEqual([[false], [false]]);

    // The first call's timer fires while the second call owns the paused
    // state: it must resolve without re-enabling correction early.
    await act(async () => {
      await firstTracked;
    });
    expect(firstState.done).toBe(true);
    expect(fake.setOffsetProjectionEnabled.mock.calls).toEqual([[false], [false]]);

    // The second call then completes on its own and re-enables correction.
    flushQueued(harness, 8);
    await act(async () => {
      await secondTracked;
    });
    expect(secondState.done).toBe(true);
    expect(fake.setOffsetProjectionEnabled).toHaveBeenLastCalledWith(true);
    expect(fake.scrollTo.mock.calls.length).toBe(2);
  });
});
