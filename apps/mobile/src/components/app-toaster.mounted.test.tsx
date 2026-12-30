import {
  ancestors,
  harness,
  hostAncestors,
  hostsOfType,
  mount,
  raise,
  rerender,
  resetToasterHarness,
  routeScene,
  theToaster,
  toastText,
  unmountToasterHarness,
} from '@/components/app-toaster.test-helpers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { act, type ReactTestInstance } from '@/test/renderer';
import { Sheet } from '@/components/ui/sheet';
import { SheetHeader } from '@/components/sheet-header';

describe('app-toaster', () => {
  function sheet(visible: boolean, content: ReactNode = createElement('SheetBody')) {
    return (
      <Sheet visible={visible} onClose={() => undefined}>
        {content}
      </Sheet>
    );
  }

  beforeEach(resetToasterHarness);
  afterEach(unmountToasterHarness);

  it('draws a toast raised while an Android sheet is open at the top of that sheet', async () => {
    await mount(createElement('Screen', null, sheet(true)));

    raise('Couldn’t load MCP servers');

    expect(ancestors(toastText('Couldn’t load MCP servers'))).toContain('BottomSheet');
    expect(theToaster().props).toMatchObject({
      position: 'top-center',
      fullWindowOverlay: false,
      // The container spans from the toast down, so the toast is inside its
      // parent's rect and stays in the accessibility tree.
      positionerStyle: { bottom: 0 },
    });
    // Touches outside the toast's own box reach the sheet: the nearest view
    // around the Toaster is the anchor over the sheet's frame.
    const [anchor] = hostAncestors(theToaster());
    expect(anchor?.props.pointerEvents).toBe('box-none');
  });

  it('hands the toasts back to the app tree once the sheet starts to close', async () => {
    await mount(createElement('Screen', null, sheet(true)));
    raise('Saved');
    expect(ancestors(toastText('Saved'))).toContain('BottomSheet');

    // The sheet stays mounted until the native dismissal reports; the toast must
    // not leave with it.
    rerender(createElement('Screen', null, sheet(false)));

    expect(hostsOfType('BottomSheet')).toHaveLength(1);
    expect(ancestors(toastText('Saved'))).not.toContain('BottomSheet');
    expect(theToaster().props.position).toBe('bottom-center');
  });

  it('draws in the top sheet when a sheet opens over another', async () => {
    await mount(createElement('Screen', null, sheet(true, sheet(true, createElement('Inner')))));

    raise('That URL is already saved.');

    const inner = ancestors(toastText('That URL is already saved.'));
    expect(inner.filter(type => type === 'BottomSheet')).toHaveLength(2);
  });

  it.each(['formSheet', 'modal'])(
    'draws a toast raised from a focused Android %s route inside its scene',
    async presentation => {
      const focused = { current: true };
      const listeners = new Map<string, () => void>();
      await mount(routeScene(presentation, focused, listeners));

      raise('Couldn’t load that language');

      expect(ancestors(toastText('Couldn’t load that language'))).toContain('Scene');

      // A blurred scene — covered or dismissing — hands the toasts back.
      act(() => {
        focused.current = false;
        listeners.get('blur')?.();
      });
      expect(ancestors(toastText('Couldn’t load that language'))).not.toContain('Scene');
    }
  );

  it('keeps the toasts in the app tree for a card screen', async () => {
    await mount(routeScene('card', { current: true }, new Map()));

    raise('Link copied');

    expect(ancestors(toastText('Link copied'))).not.toContain('Scene');
  });

  it('keeps the root Toaster on iOS while sheets and route sheets are open', async () => {
    harness.platform.OS = 'ios';
    await mount(
      createElement(
        'Screen',
        null,
        sheet(true, sheet(true)),
        routeScene('formSheet', { current: true }, new Map())
      )
    );

    raise('Couldn’t load MCP servers');

    const placement = ancestors(toastText('Couldn’t load MCP servers'));
    expect(placement).not.toContain('BottomSheet');
    expect(placement).not.toContain('Scene');
    // Main's root Toaster, unchanged: bottom, window-level overlay, the
    // accessibility anchor, sonner's own padding and font scaling.
    expect(theToaster().props).toMatchObject({
      position: 'bottom-center',
      fullWindowOverlay: true,
      positionerStyle: { top: 0 },
    });
    expect(theToaster().props.maxFontSizeMultiplier).toBeUndefined();
    const toastOptions = theToaster().props.toastOptions as { style: { paddingVertical?: number } };
    expect(toastOptions.style.paddingVertical).toBeUndefined();
  });
});

describe('app-toaster.sheet-clearance', () => {
  function sheet(visible: boolean, content: ReactNode = createElement('SheetBody')) {
    return (
      <Sheet visible={visible} onClose={() => undefined}>
        {content}
      </Sheet>
    );
  }

  beforeEach(resetToasterHarness);
  afterEach(unmountToasterHarness);

  /** The view whose className carries `fragment`: the anchor or the header. */
  function hostWithClass(fragment: string): ReactTestInstance {
    const host = hostsOfType('View').find(node =>
      String(node.props.className ?? '').includes(fragment)
    );
    if (!host) {
      throw new Error(`No view with class "${fragment}"`);
    }
    return host;
  }

  /** Runs a view's real layout handler, as the native layout pass does. */
  function layOut(host: ReactTestInstance) {
    act(() => {
      (host.props.onLayout as () => void)();
    });
  }

  function toastOffset(): number {
    return theToaster().props.offset as number;
  }

  const onDone = vi.fn<() => void>();

  function confirmSheet() {
    return sheet(
      true,
      <>
        <SheetHeader title="Discard changes?" variant="close" topInset="never" onDone={onDone} />
        {createElement('Message')}
        {createElement('DiscardButton')}
      </>
    );
  }

  /**
   * The window rects the emulator reported for the "Discard changes?" confirm at
   * font scale 2.0, in dp: the sheet's content frame starts at 606.9 and its
   * header ends at 732.2, 125.3 below it.
   */
  it('starts the Android in-sheet toast below the real SheetHeader once it lays out', async () => {
    await mount(createElement('Screen', null, confirmSheet()));
    raise('That URL is already saved.');

    harness.frames.anchor = { top: 606.9, bottom: 914.3 };
    harness.frames.header = { top: 606.9, bottom: 732.2 };
    layOut(hostWithClass('absolute inset-0'));
    layOut(hostWithClass('border-b'));

    expect(toastOffset()).toBeGreaterThanOrEqual(732.2 - 606.9);
    // The text stays at a size the space under a short sheet's header can hold.
    expect(theToaster().props.maxFontSizeMultiplier).toBe(1.4);

    // The header grows (a larger font scale): its next layout moves the toast.
    harness.frames.header = { top: 606.9, bottom: 760 };
    layOut(hostWithClass('border-b'));
    expect(toastOffset()).toBeGreaterThanOrEqual(760 - 606.9);
  });

  /**
   * A full-height sheet's content frame starts at the window top, under the
   * status bar: the toast must never start inside it, header or not.
   */
  it('keeps the Android in-sheet toast out of the status bar', async () => {
    harness.insets.top = 24;
    await mount(createElement('Screen', null, sheet(true)));
    raise('That URL is already saved.');

    harness.frames.anchor = { top: 0, bottom: 800 };
    layOut(hostWithClass('absolute inset-0'));

    expect(toastOffset()).toBeGreaterThanOrEqual(24);
  });
});
