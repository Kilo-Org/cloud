import {
  flush,
  lifecycle,
  mount,
  native,
  platform,
  resetUnlockMocks,
  retry,
  storage,
  unlockRoot,
  unmountUnlock,
} from '@/components/app-unlock-screen.test-helpers';
import { type ElementType, useLayoutEffect, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from '@/test/renderer';
import { isAppUnlocked, whenAppUnlocked } from '@/lib/app-lock-state';
import { useAppUnlock } from '@/lib/app-unlock-context';
import { holdModalSurface, isModalSurfacePresented } from '@/lib/modal-surface-veil';

describe('app-root-providers.app-lock', () => {
  beforeEach(resetUnlockMocks);
  afterEach(unmountUnlock);

  it('keeps a background lock published over an earlier unlocked render', async () => {
    const unlockWaits: Promise<boolean>[] = [];

    // Locks the app from the unlocked render's layout phase, before React
    // flushes that commit's passive effects. A React effect that republished
    // the commit's status would overwrite the newer synchronous lock and wake
    // an unlock waiter for the locked app.
    function LockDuringUnlockedCommit() {
      const { status } = useAppUnlock();
      const locked = useRef(false);
      useLayoutEffect(() => {
        if (status !== 'unlocked' || locked.current) {
          return;
        }
        locked.current = true;
        // Keep the background return locked: a background lock that immediately
        // re-authenticates would unlock again whether or not the stale effect ran.
        native.authenticateAsync.mockResolvedValue({ success: false, error: 'user_cancel' });
        // Freeze the clock before the transition so the provider captures a
        // deterministic startedAt, then advance exactly to the lock threshold.
        const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
        lifecycle.change('background');
        clock.mockReturnValue(300_000);
        lifecycle.change('active');
        clock.mockRestore();
        unlockWaits.push(whenAppUnlocked(50));
      }, [status]);
      return null;
    }

    await mount(<LockDuringUnlockedCommit />);

    const waiter = unlockWaits[0];
    if (!waiter) {
      throw new Error('the unlock transition did not run the background lock');
    }
    expect(await waiter).toBe(false);
    expect(isAppUnlocked()).toBe(false);
  });
});

describe('app-root-providers.portal-host', () => {
  beforeEach(resetUnlockMocks);
  afterEach(unmountUnlock);

  function portalHosts(): ReactTestInstance[] {
    return unlockRoot().findAllByType('PortalHost' as ElementType);
  }

  it('does not mount the portal host while the unlock preference loads', async () => {
    const read = Promise.withResolvers<string | null>();
    storage.getItemAsync.mockReturnValueOnce(read.promise);

    await mount();

    expect(portalHosts()).toHaveLength(0);
  });

  it('does not mount the portal host while the app is locked', async () => {
    native.authenticateAsync.mockResolvedValue({ success: false, error: 'user_cancel' });

    await mount();

    expect(portalHosts()).toHaveLength(0);
  });

  it('mounts the portal host once the app is unlocked', async () => {
    await mount();

    expect(portalHosts()).toHaveLength(1);
  });
});

describe('app-root-providers.action-sheet', () => {
  beforeEach(resetUnlockMocks);
  afterEach(unmountUnlock);

  it.each(['ios', 'android'])('uses the shared action-sheet renderer on %s', async os => {
    platform.OS = os;
    await mount();

    const sheets = unlockRoot().findAllByType('ActionSheetProvider' as ElementType);

    expect(sheets).toHaveLength(1);
    expect(sheets[0]?.props.useCustomActionSheet).toBe(true);
  });
});

describe('app-root-providers.modal-veil', () => {
  beforeEach(() => {
    resetUnlockMocks();
  });

  afterEach(async () => {
    await unmountUnlock();
    expect(isModalSurfacePresented()).toBe(false);
  });

  /** The view that wraps the navigator, the app chrome and the offline banner. */
  function coveredContent(): ReactTestInstance {
    const guard = unlockRoot().find(
      node =>
        typeof node.type === 'string' &&
        typeof node.props.onStartShouldSetResponderCapture === 'function'
    );
    const [covered] = guard.children;
    if (typeof covered === 'string' || covered === undefined) {
      throw new Error('the covered view is not the first child of the touch guard');
    }
    return covered;
  }

  it('leaves the navigator exposed and tappable while no surface is open', async () => {
    await mount();

    expect(coveredContent().props).toMatchObject({
      accessibilityElementsHidden: false,
      importantForAccessibility: 'auto',
      pointerEvents: 'auto',
    });
  });

  it('takes the covered screen out of the accessibility tree while a surface is open', async () => {
    await mount();

    let release = (): void => undefined;
    act(() => {
      release = holdModalSurface();
    });

    expect(coveredContent().props).toMatchObject({
      accessibilityElementsHidden: true,
      importantForAccessibility: 'no-hide-descendants',
      pointerEvents: 'none',
    });

    act(() => {
      release();
    });

    expect(coveredContent().props).toMatchObject({
      accessibilityElementsHidden: false,
      importantForAccessibility: 'auto',
      pointerEvents: 'auto',
    });
  });

  /**
   * The surface itself must stay reachable: it renders into the `PortalHost`, so
   * the host is the hidden view's sibling, never its descendant. A refactor that
   * wraps both together would hide the open dialog from the same screen reader.
   */
  it('keeps the portal host that renders the surface outside the hidden view', async () => {
    await mount();

    let release = (): void => undefined;
    act(() => {
      release = holdModalSurface();
    });

    const covered = coveredContent();

    expect(covered.findAllByType('PortalHost' as never)).toHaveLength(0);
    expect(
      unlockRoot()
        .findByType('PortalHost' as never)
        .parent?.children.some(child => child === covered)
    ).toBe(true);

    act(() => {
      release();
    });
  });

  /**
   * Two surfaces stack in the app (a preview overlay opens a rename card): the
   * first close must not reveal the screen while the second is still up, and the
   * covered presentation must end only with the last one.
   */
  it('stays covered until the last open surface closes', async () => {
    await mount();

    let releaseCard = (): void => undefined;
    let releasePreview = (): void => undefined;
    act(() => {
      releasePreview = holdModalSurface();
      releaseCard = holdModalSurface();
    });

    act(() => {
      releaseCard();
    });

    expect(coveredContent().props.importantForAccessibility).toBe('no-hide-descendants');

    act(() => {
      releasePreview();
    });

    expect(coveredContent().props.importantForAccessibility).toBe('auto');
  });

  it('reveals the unlock surface when the app locks with a modal surface open', async () => {
    await mount();

    let release = (): void => undefined;
    act(() => {
      release = holdModalSurface();
    });
    expect(coveredContent().props.pointerEvents).toBe('none');

    native.authenticateAsync.mockResolvedValueOnce({ success: false, error: 'user_cancel' });
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    await flush(() => {
      lifecycle.change('background');
      now.mockReturnValue(300_000);
      lifecycle.change('active');
    });
    now.mockRestore();

    expect(unlockRoot().findAllByType('PortalHost' as ElementType)).toHaveLength(0);
    expect(coveredContent().props).toMatchObject({
      accessibilityElementsHidden: false,
      importantForAccessibility: 'auto',
      pointerEvents: 'auto',
    });
    expect(retry()?.props).toMatchObject({ disabled: false });

    act(() => {
      release();
    });
  });
});
