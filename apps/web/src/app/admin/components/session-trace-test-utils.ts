import type { LinkedomInstance } from '@/tests/setup/installLinkedom';

/**
 * Configures a linkedom installation for loading `react-dom/client` after the
 * globals are installed.
 */
export function prepareLinkedomForReact({ window, document }: LinkedomInstance) {
  // React DOM checks `oninput` presence when initializing modern input events.
  document.oninput = null;
  // React DOM's development build reads `window.location.protocol` when the
  // linkedom navigator identifies as Chrome.
  Object.defineProperty(window, 'location', {
    value: { href: 'https://example.test/', protocol: 'https:' },
    configurable: true,
    writable: true,
  });
}

type MockResizeObserverEntry = {
  target: Element;
  contentRect: { height: number };
};

type MockResizeObserverInstance = {
  readonly callback: ResizeObserverCallback;
  readonly targets: Set<Element>;
  observe(target: Element): void;
  unobserve(target: Element): void;
  disconnect(): void;
};

/**
 * Creates an isolated ResizeObserver mock plus helpers to dispatch resize
 * observations and reset the active observer set between tests.
 */
export function createMockResizeObserver() {
  const activeObservers = new Set<MockResizeObserverInstance>();

  class MockResizeObserver implements MockResizeObserverInstance {
    readonly targets = new Set<Element>();

    constructor(readonly callback: ResizeObserverCallback) {
      activeObservers.add(this);
    }

    observe(target: Element) {
      this.targets.add(target);
    }

    unobserve(target: Element) {
      this.targets.delete(target);
    }

    disconnect() {
      this.targets.clear();
      activeObservers.delete(this);
    }
  }

  function triggerResize(row: Element, height: number) {
    const entry: MockResizeObserverEntry = { target: row, contentRect: { height } };
    for (const observer of activeObservers) {
      if (!observer.targets.has(row)) continue;
      observer.callback(
        [entry as unknown as ResizeObserverEntry],
        observer as unknown as ResizeObserver
      );
    }
  }

  function clear() {
    activeObservers.clear();
  }

  return { MockResizeObserver, triggerResize, clear };
}
