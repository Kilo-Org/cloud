/* eslint-disable typescript-eslint/no-deprecated -- DOM-free mounted React Native assertions. */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppLockStatus, AppUnlockStatusContext } from '@/lib/app-unlock-status-context';
import { SHEET_TOUCH_SETTLE_MS } from '@/lib/sheet-touch-guard';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';

import { useSheetHost } from './use-sheet-host';

type HarnessProps = Readonly<{
  visible: boolean;
}>;

function Harness({ visible }: HarnessProps) {
  const { mounted, onDismiss } = useSheetHost(visible);
  return createElement('View', { testID: 'sheet-host', mounted, onDismiss });
}

function mount(visible: boolean, status: AppLockStatus): TestRenderer.ReactTestRenderer {
  const result: { renderer?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    result.renderer = TestRenderer.create(
      createElement(
        AppUnlockStatusContext.Provider,
        { value: status },
        createElement(Harness, { visible })
      )
    );
  });
  if (!result.renderer) {
    throw new Error('renderer was not created');
  }
  return result.renderer;
}

function update(
  renderer: TestRenderer.ReactTestRenderer,
  visible: boolean,
  status: AppLockStatus
): void {
  act(() => {
    renderer.update(
      createElement(
        AppUnlockStatusContext.Provider,
        { value: status },
        createElement(Harness, { visible })
      )
    );
  });
}

function hostNode(renderer: TestRenderer.ReactTestRenderer): ReactTestInstance {
  return renderer.root.find(node => node.props.testID === 'sheet-host');
}

function isMounted(renderer: TestRenderer.ReactTestRenderer): boolean {
  return hostNode(renderer).props.mounted === true;
}

function dismiss(renderer: TestRenderer.ReactTestRenderer): void {
  const handler: unknown = hostNode(renderer).props.onDismiss;
  if (typeof handler !== 'function') {
    throw new TypeError('expected an onDismiss handler');
  }
  act(() => {
    (handler as () => void)();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useSheetHost', () => {
  it('drops a locked sheet host as soon as it closes', () => {
    const renderer = mount(true, 'locked');
    expect(isMounted(renderer)).toBe(true);

    update(renderer, false, 'locked');

    expect(isMounted(renderer)).toBe(false);
  });

  it('drops a preference-loading sheet host as soon as it closes', () => {
    const renderer = mount(true, 'preference-loading');
    expect(isMounted(renderer)).toBe(true);

    update(renderer, false, 'preference-loading');

    expect(isMounted(renderer)).toBe(false);
  });

  it('keeps a presented sheet host until dismissal settles', () => {
    const renderer = mount(true, 'unlocked');

    update(renderer, false, 'unlocked');
    expect(isMounted(renderer)).toBe(true);

    dismiss(renderer);
    act(() => {
      vi.advanceTimersByTime(SHEET_TOUCH_SETTLE_MS - 1);
    });
    expect(isMounted(renderer)).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(isMounted(renderer)).toBe(false);
  });

  it('waits for native dismissal after unlocking while the sheet stays open', () => {
    const renderer = mount(true, 'locked');

    update(renderer, true, 'unlocked');
    update(renderer, false, 'unlocked');
    expect(isMounted(renderer)).toBe(true);

    dismiss(renderer);
    act(() => {
      vi.advanceTimersByTime(SHEET_TOUCH_SETTLE_MS);
    });
    expect(isMounted(renderer)).toBe(false);
  });

  it('keeps a presented sheet host mounted when app lock engages during dismissal', () => {
    const renderer = mount(true, 'unlocked');

    update(renderer, false, 'unlocked');
    update(renderer, false, 'locked');

    expect(isMounted(renderer)).toBe(true);
  });

  it('reopening while a dismissal timer is pending clears the timer', () => {
    const renderer = mount(true, 'unlocked');

    update(renderer, false, 'unlocked');
    dismiss(renderer);
    update(renderer, true, 'unlocked');
    act(() => {
      vi.advanceTimersByTime(SHEET_TOUCH_SETTLE_MS);
    });

    expect(isMounted(renderer)).toBe(true);
  });
});
