import { installLinkedom, type LinkedomWindow } from '@/tests/setup/installLinkedom';

export type WindowWithEvent = LinkedomWindow & {
  Event: typeof Event;
  HTMLInputElement?: { prototype: HTMLInputElement };
};

export type FrameRequestCallback = (time: number) => void;

export function installRepositoryFilterDom(): {
  window: WindowWithEvent;
  document: Document;
  container: HTMLElement;
  cleanup: () => void;
} {
  const { window, document, container, cleanup } = installLinkedom();
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      value: { protocol: 'http:' },
      configurable: true,
    });
  }
  // linkedom does not expose oninput by default, which makes React treat input events as unsupported.
  Object.defineProperty(document, 'oninput', {
    value: null,
    configurable: true,
    writable: true,
  });
  return {
    window: window as unknown as WindowWithEvent,
    document,
    container,
    cleanup,
  };
}

export function makeRepositories(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    fullName: `org-${index}/repo-${index}`,
    name: `repo-${index}`,
    private: index % 2 === 0,
  }));
}

export function installAnimationFrameQueue() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const globals = globalThis as typeof globalThis & {
    requestAnimationFrame?: (callback: FrameRequestCallback) => number;
    cancelAnimationFrame?: (handle: number) => void;
  };
  const previousRequest = globals.requestAnimationFrame;
  const previousCancel = globals.cancelAnimationFrame;
  globals.requestAnimationFrame = callback => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  };
  globals.cancelAnimationFrame = id => {
    callbacks.delete(id);
  };
  return {
    pending: () => callbacks.size,
    flush: () => {
      const current = [...callbacks.entries()];
      callbacks.clear();
      for (const [, callback] of current) callback(0);
    },
    cleanup: () => {
      globals.requestAnimationFrame = previousRequest;
      globals.cancelAnimationFrame = previousCancel;
    },
  };
}

export function repositoryItems(root: ParentNode, selector: string) {
  return [...root.querySelectorAll(selector)].filter(
    item => item.getAttribute('data-value') !== '__all_repositories__'
  );
}
