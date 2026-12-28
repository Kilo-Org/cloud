import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useOwnedKeyboard } from './use-owned-keyboard';

type KeyboardSnapshot = { height: number; isVisible: boolean; progress: number };

// The keyboard store `react-native-keyboard-controller` exposes, driven the way
// a pushed screen or a sheet raises and drops unowned keyboard frames.
const keyboard = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let snapshot: KeyboardSnapshot = { height: 0, isVisible: false, progress: 0 };
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setSnapshot: (height: number, isVisible: boolean, progress?: number) => {
      snapshot = {
        height,
        isVisible,
        progress: progress ?? (isVisible ? 1 : 0),
      };
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

vi.mock('react-native-keyboard-controller', async () => {
  const React = await import('react');
  return {
    useKeyboardState: (selector?: (snapshot: KeyboardSnapshot) => unknown) => {
      const getSelected = () => {
        const snapshot = keyboard.getSnapshot();
        return selector ? selector(snapshot) : snapshot;
      };
      return React.useSyncExternalStore(keyboard.subscribe, getSelected, getSelected);
    },
  };
});

// Focus effects run on mount and release ownership on blur, matching
// expo-router's useFocusEffect contract.
const focus = vi.hoisted(() => {
  const listeners = new Set<(focused: boolean) => void>();
  return {
    focused: true,
    subscribe: (listener: (focused: boolean) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: boolean) => {
      if (next === focus.focused) {
        return;
      }
      focus.focused = next;
      for (const listener of listeners) {
        listener(next);
      }
    },
  };
});

vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useFocusEffect: (effect: () => (() => void) | undefined) => {
      useEffect(() => {
        let cleanup: (() => void) | undefined = undefined;
        let active = false;
        const apply = (next: boolean) => {
          if (next === active) {
            return;
          }
          active = next;
          if (next) {
            const destroy = effect();
            cleanup = typeof destroy === 'function' ? destroy : undefined;
            return;
          }
          const destroy = cleanup;
          cleanup = undefined;
          destroy?.();
        };
        apply(focus.focused);
        const unsubscribe = focus.subscribe(apply);
        return () => {
          unsubscribe();
          if (cleanup !== undefined) {
            cleanup();
          }
        };
      }, [effect]);
    },
  };
});

type OwnedKeyboard = ReturnType<typeof useOwnedKeyboard>;

let latest: OwnedKeyboard | undefined = undefined;
let renders = 0;

function Harness() {
  renders += 1;
  latest = useOwnedKeyboard();
  return null;
}

function result(): OwnedKeyboard {
  if (latest === undefined) {
    throw new Error('the hook did not mount');
  }
  return latest;
}

function mount(): TestRenderer.ReactTestRenderer {
  latest = undefined;
  renders = 0;
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    holder.current = TestRenderer.create(createElement(Harness));
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function showKeyboard(height: number): void {
  act(() => {
    keyboard.setSnapshot(height, true);
  });
}

function hideKeyboard(): void {
  act(() => {
    keyboard.setSnapshot(0, false);
  });
}

function focusInput(): void {
  act(() => {
    result().handleInputFocus();
  });
}

function blurInput(): void {
  act(() => {
    result().handleInputBlur();
  });
}

function blurFocusEffect(): void {
  act(() => {
    focus.set(false);
  });
}

describe('useOwnedKeyboard', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    keyboard.setSnapshot(0, false);
    focus.focused = true;
    latest = undefined;
    renders = 0;
  });

  it('does not rerender for keyboard updates while ownership is unowned', () => {
    const renderer = mount();
    expect(renders).toBe(1);
    expect(result()).toMatchObject({ owned: false, occlusion: 0 });

    showKeyboard(120);
    showKeyboard(240);
    showKeyboard(300);
    hideKeyboard();

    expect(renders).toBe(1);
    expect(result()).toMatchObject({ owned: false, occlusion: 0 });
    renderer.unmount();
  });

  it('tracks visible height while owned and ignores unchanged occlusion', () => {
    const renderer = mount();
    focusInput();
    expect(result().owned).toBe(true);
    expect(renders).toBe(2);

    showKeyboard(300);
    expect(result().occlusion).toBe(300);
    expect(renders).toBe(3);

    // A progress-only animation frame keeps the same occlusion and must not
    // rerender the screen.
    act(() => {
      keyboard.setSnapshot(300, true, 0.5);
    });
    expect(renders).toBe(3);

    showKeyboard(220);
    expect(result().occlusion).toBe(220);
    expect(renders).toBe(4);
    renderer.unmount();
  });

  it('stays owned across a hide and re-show while the input stays focused', () => {
    const renderer = mount();
    focusInput();

    showKeyboard(280);
    expect(result()).toMatchObject({ owned: true, occlusion: 280 });

    hideKeyboard();
    expect(result()).toMatchObject({ owned: true, occlusion: 0 });

    showKeyboard(260);
    expect(result()).toMatchObject({ owned: true, occlusion: 260 });
    renderer.unmount();
  });

  it('releases occlusion on blur and ignores the following keyboard hide', () => {
    const renderer = mount();
    focusInput();
    showKeyboard(300);
    const beforeBlur = renders;

    blurInput();
    expect(result()).toMatchObject({ owned: false, occlusion: 0 });
    expect(renders).toBe(beforeBlur + 1);

    const afterBlur = renders;
    hideKeyboard();
    showKeyboard(200);
    expect(renders).toBe(afterBlur);
    expect(result()).toMatchObject({ owned: false, occlusion: 0 });
    renderer.unmount();
  });

  it('releases occlusion and rerenders on focus-effect cleanup', () => {
    const renderer = mount();
    focusInput();
    showKeyboard(300);
    const beforeBlur = renders;

    blurFocusEffect();
    expect(result()).toMatchObject({ owned: false, occlusion: 0 });
    expect(renders).toBe(beforeBlur + 1);

    const afterBlur = renders;
    hideKeyboard();
    expect(renders).toBe(afterBlur);
    renderer.unmount();
  });
});
