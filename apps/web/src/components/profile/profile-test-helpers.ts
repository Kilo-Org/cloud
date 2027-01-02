import { installLinkedom } from '@/tests/setup/installLinkedom';

export function installDom(): {
  document: Document;
  container: HTMLElement;
  cleanup: () => void;
} {
  const { window, document, container, cleanup } = installLinkedom({
    globals: {
      requestAnimationFrame: (callback: FrameRequestCallback) =>
        setTimeout(() => callback(Date.now()), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
    },
  });
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      value: { protocol: 'http:' },
      configurable: true,
    });
  }
  return { document, container, cleanup };
}

export function button(container: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found as HTMLButtonElement;
}
