import {
  mount,
  platform,
  resetUnlockMocks,
  unlockRoot,
  unmountUnlock,
} from '@/components/app-unlock-screen.test-helpers';
import { type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, type ReactTestInstance } from '@/test/renderer';
import { holdModalSurface, isModalSurfacePresented } from '@/lib/modal-surface-veil';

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
    const portalHost = unlockRoot().findByType('PortalHost' as never);
    const holder = portalHost.parent;
    if (!holder) {
      throw new Error('PortalHost has no parent');
    }
    const [covered] = holder.children;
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
});
